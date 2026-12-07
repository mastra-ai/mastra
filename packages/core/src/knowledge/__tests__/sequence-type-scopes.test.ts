import { beforeEach, describe, expect, it } from 'vitest';
import type { KnowledgeSequencesStorage, KnowledgeStorage } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import type { KnowledgeScopeDeclarations } from '../declarations';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';
import { agentRunContext } from './agent-run-context';

type Result = Record<string, any>;

// `org:acme` guards `refund` items with `team:acme:finance` and `salary` items with `team:acme:hr`,
// a scope nobody ever writes to. `team:acme:audit` reads every team; `admin:acme` owns the org.
function declarations(extra: KnowledgeScopeDeclarations = {}): KnowledgeScopeDeclarations {
  return {
    ...knowledgeMemoryScopes(),
    'org:$orgId': {
      access: [
        { principal: 'self', role: 'editor' },
        { principal: 'admin:$orgId', role: 'owner' },
      ],
      typeScopes: { refund: 'team:$orgId:finance', salary: 'team:$orgId:hr' },
    },
    'admin:$orgId': { access: [{ principal: 'self', role: 'owner' }] },
    'team:$orgId:$teamId': {
      access: [
        { principal: 'self', role: 'contributor' },
        { principal: 'team:$orgId:audit', role: 'viewer' },
      ],
    },
    ...extra,
  };
}

const ORG = ['org:acme'];
const FINANCE = ['org:acme', 'team:acme:finance'];
const AUDIT = ['org:acme', 'team:acme:audit'];
const ADMIN = ['org:acme', 'admin:acme'];

describe('typeScopes: a type guarded by another scope', () => {
  let storage: InMemoryStore;
  let store: KnowledgeStorage;
  let sequences: KnowledgeSequencesStorage;
  let knowledge: Knowledge;

  const as = (agentId: string, held: string[], k = knowledge) => {
    const tools = k.createTools();
    return async (tool: string, input: Record<string, unknown>): Promise<Result> =>
      (await tools[tool]!.execute!(input as never, agentRunContext(agentId, held) as never)) as Result;
  };
  const build = (scopes = declarations(), extra: Record<string, unknown> = {}) => {
    const k = new Knowledge({ storage, scopes, tools: true, ...extra });
    (k as any).logger = { warn() {}, debug() {}, info() {}, error() {} };
    return k;
  };

  // The incident log in org:acme, with one note and one refund written by finance.
  async function incidentLog() {
    const fin = as('fin', FINANCE);
    // Writing runs materialize the scopes they hold, so the guard scope exists.
    const written = await fin('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Incident log',
      body: 'Incidents.',
      sequence: { orderBy: 'timeline' },
    });
    const ref = written.page.ref as string;
    const note = (await fin('knowledge_sequence', { op: 'append', in: ref, type: 'note', body: 'checkout slow' })).item;
    const refund = (
      await fin('knowledge_sequence', { op: 'append', in: ref, type: 'refund', body: 'refunded checkout order 7' })
    ).item;
    return { id: written.page.id as string, ref, note, refund };
  }
  const bodies = (read: Result) => read.sequence.items.map((item: Result) => item.body);
  const readFor = (principals: string[]) => knowledge.readScopeFor(principals);

  beforeEach(async () => {
    storage = new InMemoryStore();
    store = (await storage.getStore('knowledge'))!;
    sequences = store.sequences!;
    knowledge = build();
  });

  describe('startup', () => {
    const refused = (scopes: KnowledgeScopeDeclarations) => () => build(scopes);

    it('refuses a type key that is not an item type', () => {
      expect(
        refused(declarations({ 'org:$orgId': { access: [], typeScopes: { 'Bad Type': 'team:$orgId:finance' } } })),
      ).toThrow(/Bad Type/);
    });
    it('refuses a guard with a param the scope does not have', () => {
      expect(refused(declarations({ 'org:$orgId': { access: [], typeScopes: { refund: 'team:$teamId:x' } } }))).toThrow(
        /\$teamId/,
      );
    });
    it('refuses a guard no declaration covers', () => {
      expect(refused(declarations({ 'org:$orgId': { access: [], typeScopes: { refund: 'vault:$orgId' } } }))).toThrow(
        /vault:\$orgId/,
      );
    });
    it('refuses a guard equal to the scope itself', () => {
      expect(refused(declarations({ 'org:$orgId': { access: [], typeScopes: { refund: 'org:$orgId' } } }))).toThrow(
        /itself/,
      );
    });
    it('refuses more than 50 entries', () => {
      const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`t${i}`, 'team:$orgId:finance']));
      expect(refused(declarations({ 'org:$orgId': { access: [], typeScopes: many } }))).toThrow(/50/);
    });
    it('refuses a concrete address remapping a type its pattern maps, and accepts one adding a type', () => {
      expect(refused(declarations({ 'org:acme': { typeScopes: { refund: 'team:acme:audit' } } }))).toThrow(/refund/);
      expect(() => build(declarations({ 'org:acme': { typeScopes: { payroll: 'team:acme:hr' } } }))).not.toThrow();
    });
    it("refuses a guard whose params aren't a leading run of the scope's params", () => {
      expect(
        refused(
          declarations({
            'room:$orgId:$roomId': {
              access: [{ principal: 'self', role: 'editor' }],
              typeScopes: { refund: 'team:$roomId:x' },
            },
          }),
        ),
      ).toThrow(/leading/);
    });
  });

  it('hides a guarded item from a reader of the page scope who cannot read the guard', async () => {
    const log = await incidentLog();
    const org = as('org', ORG);
    expect(bodies(await org('knowledge_read', { page: log.ref }))).toEqual(['checkout slow']);
    await expect(org('knowledge_read', { page: log.refund.ref })).rejects.toThrow(/not found/i);
    const found = await org('knowledge_search', { query: 'checkout', in: log.ref });
    expect(found.results.map((hit: Result) => hit.item?.body)).toEqual(['checkout slow']);
    // A page linking to the hidden item renders the link as missing.
    await org('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Postmortem',
      body: `See [[${log.refund.ref}]].`,
    });
    const postmortem = await org('knowledge_read', { page: 'Postmortem' });
    expect(JSON.stringify(postmortem)).not.toContain('refunded checkout order 7');
  });

  it('pages a list past hidden items without losing visible ones', async () => {
    const log = await incidentLog();
    const fin = as('fin', FINANCE);
    for (let i = 0; i < 3; i++)
      await fin('knowledge_sequence', { op: 'append', in: log.ref, type: 'refund', body: `r${i}` });
    await fin('knowledge_sequence', { op: 'append', in: log.ref, body: 'untyped' });
    const read = await readFor(ORG);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await sequences.listItems({ sequenceId: log.id, read, limit: 1, ...(cursor ? { cursor } : {}) });
      seen.push(...page.items.map(item => item.body!));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen.sort()).toEqual(['checkout slow', 'untyped']);
  });

  it('shows a guarded item to a viewer of the guard, and refuses its writes naming the guard', async () => {
    const log = await incidentLog();
    const audit = as('aud', AUDIT);
    expect(bodies(await audit('knowledge_read', { page: log.ref }))).toContain('refunded checkout order 7');
    await expect(audit('knowledge_sequence', { op: 'append', in: log.ref, type: 'refund', body: 'x' })).rejects.toThrow(
      'Appending a "refund" item needs contributor on "team:acme:finance"; this run has viewer there.',
    );
  });

  it('lets a contributor on both scopes append, edit and remove its own guarded item', async () => {
    const log = await incidentLog();
    const fin = as('fin', FINANCE);
    const edited = await fin('knowledge_sequence', {
      op: 'edit',
      item: log.refund.ref,
      version: log.refund.version,
      type: 'refund',
      body: 'refunded twice',
    });
    expect(edited.item).toMatchObject({ body: 'refunded twice', version: 2 });
    expect(await fin('knowledge_sequence', { op: 'remove', item: edited.item.ref, version: 2 })).toEqual({
      removed: edited.item.ref,
    });
  });

  it("refuses a guarded append without naming a guard the run can't read, and writes nothing", async () => {
    const log = await incidentLog();
    const before = await store.listPageActivity({ read: 'all' as never, pageId: log.id });
    await expect(
      as('org', ORG)('knowledge_sequence', { op: 'append', in: log.ref, type: 'refund', body: 'x' }),
    ).rejects.toThrow('Appending a "refund" item isn\'t allowed in "org:acme" for this run.');
    expect((await sequences.listItems({ sequenceId: log.id, read: 'all', limit: 10 })).items).toHaveLength(2);
    expect((await store.listPageActivity({ read: 'all' as never, pageId: log.id })).events).toHaveLength(
      before.events.length,
    );
  });

  it('needs the guard to retype an item into or out of a guarded type', async () => {
    const log = await incidentLog();
    const org = as('org', ORG);
    const mine = (await org('knowledge_sequence', { op: 'append', in: log.ref, type: 'note', body: 'mine' })).item;
    await expect(
      org('knowledge_sequence', { op: 'edit', item: mine.ref, version: 1, type: 'refund', body: 'mine' }),
    ).rejects.toThrow(/"refund" item isn't allowed/);
    const fin = as('fin', FINANCE);
    // Finance retypes its refund to a note; the org run then sees it, but finance still owns it.
    await fin('knowledge_sequence', {
      op: 'edit',
      item: log.refund.ref,
      version: 1,
      type: 'note',
      body: 'was a refund',
    });
    const audit = as('aud', ['org:acme', 'team:acme:audit']);
    const viewerOwned = (await audit('knowledge_sequence', { op: 'append', in: log.ref, type: 'note', body: 'a' }))
      .item;
    await expect(
      audit('knowledge_sequence', { op: 'edit', item: viewerOwned.ref, version: 1, type: 'refund', body: 'a' }),
    ).rejects.toThrow(/needs contributor on "team:acme:finance"/);
  });

  it('refuses an edit when the item turns guarded under the lock', async () => {
    const log = await incidentLog();
    const org = as('org', ORG);
    const mine = (await org('knowledge_sequence', { op: 'append', in: log.ref, type: 'note', body: 'mine' })).item;
    const getItem = sequences.getItem.bind(sequences);
    let retyped = false;
    // The same writer's record turns into a refund after the tool's checks passed.
    sequences.getItem = async input => {
      const found = await getItem(input);
      if (!retyped && found) {
        retyped = true;
        await sequences.upsertItem({
          sequenceId: log.id,
          externalId: mine.externalId,
          occurredAt: new Date(mine.occurredAt),
          type: 'refund',
          body: 'mine',
          writtenBy: 'agent:org',
          resolvedSchema: null,
        });
      }
      return found;
    };
    await expect(
      org('knowledge_sequence', { op: 'edit', item: mine.ref, version: 2, type: 'note', body: 'edited' }),
    ).rejects.toThrow(/not found/i);
    sequences.getItem = getItem;
    const [stored] = (
      await sequences.getItemsByExternalId({ sequenceId: log.id, externalIds: [mine.externalId] })
    ).values();
    expect(stored).toMatchObject({ type: 'refund', body: 'mine', version: 2 });
  });

  it('lets an owner moderate a guarded item only when it reads the guard', async () => {
    const log = await incidentLog();
    await expect(
      as('adm', ADMIN)('knowledge_sequence', { op: 'remove', item: log.refund.ref, version: 1 }),
    ).rejects.toThrow(/not found/i);
    const admin = as('adm', [...ADMIN, 'team:acme:audit']);
    expect(await admin('knowledge_sequence', { op: 'remove', item: log.refund.ref, version: 1 })).toEqual({
      removed: log.refund.ref,
    });
  });

  it('hides a type guarded by a scope that was never created, and refuses its writes', async () => {
    const log = await incidentLog();
    await sequences.upsertItem({
      sequenceId: log.id,
      externalId: 'host/1',
      occurredAt: new Date(),
      type: 'salary',
      body: 'raise for pat',
      writtenBy: 'host',
      resolvedSchema: null,
    });
    // AUDIT reaches team:acme:hr through a prefix, FINANCE and ADMIN not at all; none sees it.
    for (const held of [ORG, FINANCE, ADMIN, AUDIT]) {
      expect(bodies(await as('x', held)('knowledge_read', { page: log.ref }))).not.toContain('raise for pat');
    }
    await expect(
      as('fin', FINANCE)('knowledge_sequence', { op: 'append', in: log.ref, type: 'salary', body: 'x' }),
    ).rejects.toThrow(/"salary" item isn't allowed/);
    expect(
      (await sequences.listItems({ sequenceId: log.id, read: 'all', limit: 10 })).items.map(i => i.body),
    ).toContain('raise for pat');
  });

  it('hides a type a concrete address maps only from readers who cannot read its guard', async () => {
    knowledge = build(declarations({ 'org:acme': { typeScopes: { payroll: 'team:acme:hr' } } }));
    const log = await incidentLog();
    const hr = as('hr', ['org:acme', 'team:acme:hr']);
    await hr('knowledge_sequence', { op: 'append', in: log.ref, type: 'payroll', body: 'march payroll' });
    expect(bodies(await hr('knowledge_read', { page: log.ref }))).toContain('march payroll');
    // AUDIT reads team:acme:hr through its prefix rule, so it sees the item too.
    expect(bodies(await as('aud', AUDIT)('knowledge_read', { page: log.ref }))).toContain('march payroll');
    for (const held of [ORG, FINANCE]) {
      expect(bodies(await as('x', held)('knowledge_read', { page: log.ref }))).not.toContain('march payroll');
    }
  });

  it('hides a type whose guard a run reaches only through belongsTo (fails closed)', async () => {
    // desk:$orgId belongs to a resource; its resource reads it, through belongsTo only.
    knowledge = build(
      declarations({
        'org:$orgId': {
          access: [{ principal: 'self', role: 'editor' }],
          typeScopes: { refund: 'team:$orgId:finance', memo: 'desk:$orgId' },
        },
        'desk:$orgId': {
          access: [
            { principal: 'self', role: 'contributor' },
            { principal: 'resource:$resourceId', role: 'contributor' },
          ],
          belongsTo: 'resource:$resourceId',
        },
      }),
    );
    const log = await incidentLog();
    await as('desk', ['org:acme', 'desk:acme', 'resource:r1'])('knowledge_page', {
      op: 'write',
      scope: 'desk:acme',
      name: 'Desk',
      body: 'desk',
    });
    await sequences.upsertItem({
      sequenceId: log.id,
      externalId: 'host/memo',
      occurredAt: new Date(),
      type: 'memo',
      body: 'desk memo',
      writtenBy: 'host',
      resolvedSchema: null,
    });
    const viaResource = as('res', ['org:acme', 'resource:r1']);
    const desk = await viaResource('knowledge_read', { page: 'desk:acme' });
    expect(JSON.stringify(desk)).toContain('Desk');
    expect(bodies(await viaResource('knowledge_read', { page: log.ref }))).not.toContain('desk memo');
    // A run holding the guard itself reads it by address and sees the memo.
    expect(bodies(await as('desk', ['org:acme', 'desk:acme'])('knowledge_read', { page: log.ref }))).toContain(
      'desk memo',
    );
    // Writes follow reads: the resource's contributor reach on the guard doesn't let it append a memo.
    await expect(
      viaResource('knowledge_sequence', { op: 'append', in: log.ref, type: 'memo', body: 'via resource' }),
    ).rejects.toThrow(/Appending a "memo" item isn't allowed in "org:acme"/);
  });

  it('hides a type, and refuses writes of it, when a grant reaches the guard without naming its params', async () => {
    // auditor:global reads and writes every org and every team, but no grant names an org, so it can't
    // be tied to one live guard: refund and salary hide for it everywhere (fails closed).
    const base = declarations();
    knowledge = build({
      ...base,
      'org:$orgId': {
        ...base['org:$orgId']!,
        access: [...base['org:$orgId']!.access!, { principal: 'auditor:global', role: 'editor' }],
      },
      'team:$orgId:$teamId': {
        access: [
          { principal: 'self', role: 'contributor' },
          { principal: 'auditor:global', role: 'contributor' },
        ],
      },
      'auditor:$name': { access: [{ principal: 'self', role: 'owner' }] },
    });
    const log = await incidentLog();
    const aud = as('aud', ['auditor:global']);
    expect(bodies(await aud('knowledge_read', { page: log.ref }))).toEqual(['checkout slow']);
    // It still reads the guard scope itself; only the guarded type hides.
    expect(JSON.stringify(await aud('knowledge_read', { page: 'team:acme:finance' }))).toContain('team:acme:finance');
    await expect(
      aud('knowledge_sequence', { op: 'append', in: log.ref, type: 'refund', body: 'global refund' }),
    ).rejects.toThrow(/Appending a "refund" item isn't allowed in "org:acme"/);
    const stored = await sequences.listItems({ sequenceId: log.id, read: 'all', limit: 10 });
    expect(stored.items.map(item => item.body)).not.toContain('global refund');
    // Ordinary items stay writable, and the held-scopes signal lists no read-only type it can't see.
    await aud('knowledge_sequence', { op: 'append', in: log.ref, type: 'note', body: 'global note' });
    const held = await (knowledge as any).__heldScopes(agentRunContext('aud', ['auditor:global']));
    expect(JSON.stringify(held)).not.toContain('refund');
  });

  it('hides an unmapped sensitive type from all but owners of the scope, until it is mapped', async () => {
    const schemas = {
      incidents: { types: { secret: { label: 'Secret', sensitive: true as const }, note: { label: 'Note' } } },
    };
    knowledge = build(declarations(), { propertySchemas: schemas });
    const fin = as('fin', FINANCE);
    const log = await fin('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Incident log',
      body: 'x',
      sequence: { orderBy: 'timeline', itemSchema: 'incidents' },
    });
    await sequences.upsertItem({
      sequenceId: log.page.id,
      externalId: 'imp/1',
      occurredAt: new Date(),
      type: 'secret',
      body: 'the vault code',
      writtenBy: 'importer:x',
      resolvedSchema: null,
    });
    expect(bodies(await as('org', ORG)('knowledge_read', { page: log.page.ref }))).not.toContain('the vault code');
    expect(bodies(await as('adm', ADMIN)('knowledge_read', { page: log.page.ref }))).toContain('the vault code');
    // Mapped, the guard decides: finance reads it, a plain owner doesn't.
    knowledge = build(
      declarations({
        'org:$orgId': {
          access: [
            { principal: 'self', role: 'editor' },
            { principal: 'admin:$orgId', role: 'owner' },
          ],
          typeScopes: { secret: 'team:$orgId:finance' },
        },
      }),
      { propertySchemas: schemas },
    );
    expect(bodies(await as('fin', FINANCE)('knowledge_read', { page: log.page.ref }))).toContain('the vault code');
    expect(bodies(await as('adm', ADMIN)('knowledge_read', { page: log.page.ref }))).not.toContain('the vault code');
  });

  it('hides importer-written guarded items from readers without the guard', async () => {
    const log = await incidentLog();
    await sequences.upsertItems({
      sequenceId: log.id,
      items: [
        {
          externalId: 'imp/r',
          occurredAt: new Date(),
          type: 'refund',
          body: 'imported refund',
          writtenBy: 'importer:x',
          resolvedSchema: null,
        },
      ],
    });
    expect(bodies(await as('org', ORG)('knowledge_read', { page: log.ref }))).not.toContain('imported refund');
    expect(bodies(await as('fin', FINANCE)('knowledge_read', { page: log.ref }))).toContain('imported refund');
  });

  it('grants nothing through the guard to a run that cannot read the page scope', async () => {
    const log = await incidentLog();
    const finOnly = as('f2', ['team:acme:finance']);
    await expect(finOnly('knowledge_read', { page: log.ref })).rejects.toThrow(/not found/i);
    await expect(finOnly('knowledge_read', { page: log.refund.ref })).rejects.toThrow(/not found/i);
    await expect(
      finOnly('knowledge_sequence', { op: 'append', in: log.ref, type: 'refund', body: 'x' }),
    ).rejects.toThrow(/not found/i);
    await expect(
      finOnly('knowledge_sequence', { op: 'edit', item: log.refund.ref, version: 1, type: 'refund', body: 'x' }),
    ).rejects.toThrow(/not found/i);
    await expect(finOnly('knowledge_sequence', { op: 'remove', item: log.refund.ref, version: 1 })).rejects.toThrow(
      /not found/i,
    );
    expect(bodies(await as('aud', AUDIT)('knowledge_read', { page: log.ref }))).toContain('refunded checkout order 7');
  });

  it('lists the types a run reads but cannot write in its held scopes, and nothing it cannot see', async () => {
    await incidentLog();
    const audit = await knowledge.__heldScopes(agentRunContext('aud', AUDIT) as never);
    expect(audit.find(scope => scope.address === 'org:acme')).toMatchObject({
      role: 'editor',
      readOnlyItemTypes: ['refund'],
    });
    const org = await knowledge.__heldScopes(agentRunContext('org', ORG) as never);
    expect(org.find(scope => scope.address === 'org:acme')?.readOnlyItemTypes).toBeUndefined();
    const fin = await knowledge.__heldScopes(agentRunContext('fin', FINANCE) as never);
    expect(fin.find(scope => scope.address === 'org:acme')?.readOnlyItemTypes).toBeUndefined();
  });

  it('carries the hidden types in the read scope, so a store call with only that read hides them', async () => {
    const log = await incidentLog();
    const org = await readFor(ORG);
    expect(
      await sequences.getItem({ sequenceId: log.id, id: log.refund.ref.split('@').at(-1)!, read: org }),
    ).toBeNull();
    const found = await sequences.searchItems({ query: 'checkout', read: org, limit: 10 });
    expect(found.map(item => item.body)).toEqual(['checkout slow']);
    expect(
      (await sequences.searchItems({ query: 'checkout', read: 'all', limit: 10 })).map(item => item.body).sort(),
    ).toEqual(['checkout slow', 'refunded checkout order 7']);
  });

  it('drops links to a guarded item for a run that cannot see it, in item links and page totals', async () => {
    const log = await incidentLog();
    const fin = as('fin', FINANCE);
    const memo = await fin('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Memo',
      body: `See [[${log.note.ref}]] and [[${log.refund.ref}]].`,
    });
    const memoId = memo.page.id as string;
    const id = (ref: string) => ref.split('@').at(-1)!;
    const linked = async (principals: string[]) => {
      const read = await readFor(principals);
      return {
        items: (
          await store.listItemLinkWindow({ pageId: log.id, itemIds: [id(log.note.ref), id(log.refund.ref)], read })
        )
          .filter(window => window.in.edges.length > 0)
          .map(window => window.itemId)
          .sort(),
        totals: (await store.countPageLinks({ pageIds: [log.id, memoId], read }))[log.id],
      };
    };
    expect(await linked(FINANCE)).toEqual({
      items: [id(log.note.ref), id(log.refund.ref)].sort(),
      totals: { in: 1, out: 0 },
    });
    expect((await linked(ORG)).items).toEqual([id(log.note.ref)]);
  });

  it('counts only the items a full list returns', async () => {
    const log = await incidentLog();
    await sequences.upsertItem({
      sequenceId: log.id,
      externalId: 'imp/stamped',
      occurredAt: new Date(),
      type: 'refund',
      body: 'stamped refund',
      stampScopeIds: [(await store.getScopesByAddress(['org:acme']))[0]!.id],
      writtenBy: 'importer:x',
      resolvedSchema: null,
    });
    for (const principals of [ORG, FINANCE]) {
      const read = await readFor(principals);
      const [summary] = await sequences.listSequenceSummaries({ pageIds: [log.id], read });
      const all = await sequences.listItems({ sequenceId: log.id, read, limit: 100 });
      expect(summary!.itemCount).toBe(all.items.length);
    }
    const [orgSummary] = await sequences.listSequenceSummaries({ pageIds: [log.id], read: await readFor(ORG) });
    expect(orgSummary!.itemCount).toBe(1);
  });
});
