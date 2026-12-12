import { beforeEach, describe, expect, it } from 'vitest';
import type { KnowledgeSequencesStorage, KnowledgeStorage } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import type { KnowledgeScopeDeclarations } from '../declarations';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';
import { agentRunContext } from './agent-run-context';

type Result = Record<string, any>;

// In `org:acme`, members (self) edit, `admin:acme` owns and `team:acme:audit` views. Item types:
// - `refund`: members only read it (their rule is replaced), finance contributes, admins keep owner.
// - `salary`: sealed, only `team:acme:hr` reaches it; not even the admin owner.
// - `finding`: audit, a viewer of the scope, contributes these items.
// Other types keep the scope's access.
function declarations(extra: KnowledgeScopeDeclarations = {}): KnowledgeScopeDeclarations {
  return {
    ...knowledgeMemoryScopes(),
    'org:$orgId': {
      access: [
        { principal: 'self', role: 'editor' },
        { principal: 'admin:$orgId', role: 'owner' },
        { principal: 'team:$orgId:audit', role: 'viewer' },
      ],
      itemTypeAccess: {
        refund: {
          access: [
            { principal: 'self', role: 'viewer' },
            { principal: 'team:$orgId:finance', role: 'contributor' },
          ],
        },
        salary: { inheritAccess: false, access: [{ principal: 'team:$orgId:hr', role: 'contributor' }] },
        finding: { access: [{ principal: 'team:$orgId:audit', role: 'contributor' }] },
      },
    },
    'admin:$orgId': { access: [{ principal: 'self', role: 'owner' }] },
    'team:$orgId:$teamId': { access: [{ principal: 'self', role: 'contributor' }] },
    ...extra,
  };
}

const ORG = ['org:acme'];
const FINANCE = ['org:acme', 'team:acme:finance'];
const HR = ['org:acme', 'team:acme:hr'];
const AUDIT = ['team:acme:audit'];
const ADMIN = ['admin:acme'];

describe('itemTypeAccess: access to sequence items by type', () => {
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
  const hostItem = (sequenceId: string, externalId: string, type: string, body: string) =>
    sequences.upsertItem({
      sequenceId,
      externalId,
      occurredAt: new Date(),
      type,
      body,
      writtenBy: 'importer:x',
      resolvedSchema: null,
    });

  // The incident log in org:acme, with a note and a refund written by finance and an imported salary.
  async function incidentLog() {
    const fin = as('fin', FINANCE);
    const written = await fin('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Incident log',
      key: 'incident-log',
      body: 'Incidents.',
      sequence: { orderBy: 'timeline' },
    });
    const ref = written.page.ref as string;
    const note = (await fin('knowledge_sequence', { op: 'append', in: ref, type: 'note', body: 'checkout slow' })).item;
    const refund = (
      await fin('knowledge_sequence', { op: 'append', in: ref, type: 'refund', body: 'refunded checkout order 7' })
    ).item;
    const salary = await hostItem(written.page.id, 'imp/salary', 'salary', 'checkout raise for pat');
    return { id: written.page.id as string, ref, note, refund, salaryId: salary.item!.id };
  }
  const bodies = (read: Result) => read.sequence.items.map((item: Result) => item.body).sort();
  const readFor = (principals: string[]) => knowledge.readScopeFor(principals);

  beforeEach(async () => {
    storage = new InMemoryStore();
    store = (await storage.getStore('knowledge'))!;
    sequences = store.sequences!;
    knowledge = build();
  });

  describe('startup', () => {
    const refused =
      (itemTypeAccess: unknown, scope = 'org:$orgId') =>
      () =>
        build(declarations({ [scope]: { access: [{ principal: 'self', role: 'editor' }], itemTypeAccess } as never }));

    it('refuses a key that is not an item type', () => {
      expect(refused({ 'Bad Type': { access: [] } })).toThrow(/"Bad Type"/);
    });
    it('refuses an entry without an access list, or with a non-boolean inheritAccess', () => {
      expect(refused({ refund: 'team:$orgId:finance' })).toThrow(/"refund".*access/);
      expect(refused({ refund: { access: [], inheritAccess: 'no' } })).toThrow(/non-boolean inheritAccess/);
    });
    it('refuses a rule with a role that is not a Knowledge role', () => {
      expect(refused({ refund: { access: [{ principal: 'self', role: 'reader' }] } })).toThrow(/reader/);
    });
    it('refuses a rule naming a param the scope does not have', () => {
      expect(refused({ refund: { access: [{ principal: 'team:$teamId:x', role: 'viewer' }] } })).toThrow(/\$teamId/);
    });
    it('refuses a rule naming an undeclared principal', () => {
      expect(refused({ refund: { access: [{ principal: 'vault:$orgId', role: 'viewer' }] } })).toThrow(/vault:\$orgId/);
    });
    it('refuses more than 50 types', () => {
      const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`t${i}`, { access: [] }]));
      expect(refused(many)).toThrow(/50/);
    });
    it('refuses a concrete address redefining a type its pattern lists, and accepts one adding a type', () => {
      expect(() => build(declarations({ 'org:acme': { itemTypeAccess: { refund: { access: [] } } } }))).toThrow(
        /redefines a type/,
      );
      expect(() => build(declarations({ 'org:acme': { itemTypeAccess: { payroll: { access: [] } } } }))).not.toThrow();
    });
  });

  it("hides a type's items from a principal the scope's none rule denies, whatever the type grants", async () => {
    const log = await incidentLog();
    const base = declarations();
    const denied = build({
      ...base,
      'org:$orgId': {
        ...base['org:$orgId']!,
        access: [...base['org:$orgId']!.access!, { principal: 'team:$orgId:finance', role: 'none' }],
      },
    });
    const fin = as('fin', FINANCE, denied);
    await expect(fin('knowledge_read', { page: log.ref })).rejects.toThrow(/not found|No Knowledge page/i);
    await expect(fin('knowledge_sequence', { op: 'append', in: log.ref, type: 'refund', body: 'x' })).rejects.toThrow();
    // Members without the denied principal keep their reach.
    expect(bodies(await as('org', ORG, denied)('knowledge_read', { page: log.ref }))).toContain(
      'refunded checkout order 7',
    );
    expect(() =>
      build(
        declarations({
          'org:$orgId': {
            access: [{ principal: 'self', role: 'editor' }],
            // @ts-expect-error Untyped callers still receive the runtime validation error.
            itemTypeAccess: { refund: { access: [{ principal: 'team:$orgId:finance', role: 'none' }] } },
          },
        }),
      ),
    ).toThrow(/can't use role "none"/);
  });

  it('keeps item grants whose prefix does not bind an unrelated scope denial', async () => {
    const log = await incidentLog();
    const scoped = build(
      declarations({
        'audience:$orgId:public': {},
        'staff:$staffId': {},
        'org:$orgId': {
          access: [
            { principal: 'self', role: 'owner' },
            { principal: 'audience:$orgId:public', role: 'none' },
          ],
          itemTypeAccess: {
            salary: { inheritAccess: false, access: [{ principal: 'staff:reader', role: 'viewer' }] },
          },
        },
      }),
    );
    const allowed = as('staff', ['org:acme', 'staff:reader', 'audience:other:public'], scoped);
    const read = await allowed('knowledge_read', { page: log.ref });
    expect(bodies(read)).toContain('checkout raise for pat');
    const denied = as('staff', ['org:acme', 'staff:reader', 'audience:acme:public'], scoped);
    await expect(denied('knowledge_read', { page: log.ref })).rejects.toThrow(/not found|No Knowledge page/i);
  });

  it('replaces the scope rule only for the principal a type rule names', async () => {
    const log = await incidentLog();
    const org = as('org', ORG);
    // Members read refunds but can't write them; their scope role still writes other types.
    expect(bodies(await org('knowledge_read', { page: log.ref }))).toEqual([
      'checkout slow',
      'refunded checkout order 7',
    ]);
    await expect(org('knowledge_sequence', { op: 'append', in: log.ref, type: 'refund', body: 'x' })).rejects.toThrow(
      'Appending a "refund" item needs contributor on "refund" items in "org:acme"; this run has viewer there.',
    );
    await org('knowledge_sequence', { op: 'append', in: log.ref, type: 'note', body: 'member note' });
    // The admin owner isn't named, so it keeps owner on refunds and moderates finance's.
    expect(await as('adm', ADMIN)('knowledge_sequence', { op: 'remove', item: log.refund.ref, version: 1 })).toEqual({
      removed: log.refund.ref,
    });
  });

  it('lets a type rule give contributor to a principal the scope gives less', async () => {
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
    // Audit only views the scope, yet writes findings: the raise is for that type's items only.
    const audit = as('aud', AUDIT);
    const finding = (await audit('knowledge_sequence', { op: 'append', in: log.ref, type: 'finding', body: 'f1' }))
      .item;
    expect(
      (await audit('knowledge_sequence', { op: 'edit', item: finding.ref, version: 1, type: 'finding', body: 'f2' }))
        .item,
    ).toMatchObject({ body: 'f2' });
    await expect(audit('knowledge_sequence', { op: 'append', in: log.ref, type: 'note', body: 'x' })).rejects.toThrow(
      /needs contributor/,
    );
    await expect(
      audit('knowledge_sequence', { op: 'edit', item: finding.ref, version: 2, type: 'note', body: 'x' }),
    ).rejects.toThrow(/needs contributor/);
  });

  it('starts a sealed type empty: only its named principals reach it, not even owners', async () => {
    const log = await incidentLog();
    for (const held of [ORG, FINANCE, ADMIN, AUDIT]) {
      expect(bodies(await as('x', held)('knowledge_read', { page: log.ref }))).not.toContain('checkout raise for pat');
      await expect(as('x', held)('knowledge_read', { page: `${log.ref}@${log.salaryId}` })).rejects.toThrow(
        /not found/i,
      );
    }
    expect(bodies(await as('hr', HR)('knowledge_read', { page: log.ref }))).toContain('checkout raise for pat');
    await expect(
      as('fin', FINANCE)('knowledge_sequence', { op: 'append', in: log.ref, type: 'salary', body: 'x' }),
    ).rejects.toThrow('Appending a "salary" item isn\'t allowed in "org:acme" for this run.');
    await expect(
      as('adm', ADMIN)('knowledge_sequence', { op: 'remove', item: `${log.ref}@${log.salaryId}`, version: 1 }),
    ).rejects.toThrow(/not found/i);
    await as('hr', HR)('knowledge_sequence', { op: 'append', in: log.ref, type: 'salary', body: 'raise for sam' });
  });

  it("never opens an item's page: a type rule needs read on the sequence page's scope first", async () => {
    const log = await incidentLog();
    // HR and finance alone hold no read on org:acme.
    for (const [agent, held, type] of [
      ['hr', ['team:acme:hr'], 'salary'],
      ['fin', ['team:acme:finance'], 'refund'],
    ] as const) {
      const run = as(agent, [...held]);
      await expect(run('knowledge_read', { page: log.ref })).rejects.toThrow(/not found/i);
      await expect(run('knowledge_sequence', { op: 'append', in: log.ref, type, body: 'x' })).rejects.toThrow(
        /not found/i,
      );
      const found = await run('knowledge_search', { query: 'checkout' });
      expect(JSON.stringify(found)).not.toMatch(/refunded checkout|raise for pat/);
    }
    await expect(
      as('fin', ['team:acme:finance'])('knowledge_sequence', { op: 'remove', item: log.refund.ref, version: 1 }),
    ).rejects.toThrow(/not found/i);
  });

  it('keeps the scope access for types no entry lists', async () => {
    const log = await incidentLog();
    await as('org', ORG)('knowledge_sequence', { op: 'append', in: log.ref, type: 'memo', body: 'a memo' });
    expect(bodies(await as('aud', AUDIT)('knowledge_read', { page: log.ref }))).toContain('a memo');
    await expect(
      as('aud', AUDIT)('knowledge_sequence', { op: 'append', in: log.ref, type: 'memo', body: 'x' }),
    ).rejects.toThrow(/needs contributor/);
  });

  it('needs write on both types to retype an item', async () => {
    const log = await incidentLog();
    const org = as('org', ORG);
    const mine = (await org('knowledge_sequence', { op: 'append', in: log.ref, type: 'note', body: 'mine' })).item;
    await expect(
      org('knowledge_sequence', { op: 'edit', item: mine.ref, version: 1, type: 'refund', body: 'mine' }),
    ).rejects.toThrow(/"refund" items in "org:acme"; this run has viewer/);
    await expect(
      org('knowledge_sequence', { op: 'edit', item: mine.ref, version: 1, type: 'salary', body: 'mine' }),
    ).rejects.toThrow(/"salary" item isn't allowed/);
    const moved = await as('fin', FINANCE)('knowledge_sequence', {
      op: 'edit',
      item: log.refund.ref,
      version: 1,
      type: 'note',
      body: 'was a refund',
    });
    expect(moved.item).toMatchObject({ type: 'note' });
  });

  it('refuses an edit when the item turns into a type the run cannot write under the lock', async () => {
    const log = await incidentLog();
    const org = as('org', ORG);
    const mine = (await org('knowledge_sequence', { op: 'append', in: log.ref, type: 'note', body: 'mine' })).item;
    const getItem = sequences.getItem.bind(sequences);
    let retyped = false;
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

  it('decides a type a concrete address adds at that address only', async () => {
    knowledge = build(
      declarations({
        'org:acme': {
          itemTypeAccess: {
            payroll: { inheritAccess: false, access: [{ principal: 'team:acme:hr', role: 'contributor' }] },
          },
        },
      }),
    );
    const log = await incidentLog();
    await as('hr', HR)('knowledge_sequence', { op: 'append', in: log.ref, type: 'payroll', body: 'march payroll' });
    expect(bodies(await as('hr', HR)('knowledge_read', { page: log.ref }))).toContain('march payroll');
    expect(bodies(await as('org', ORG)('knowledge_read', { page: log.ref }))).not.toContain('march payroll');
    // In another org the type isn't listed, so the scope's access applies.
    const globex = as('g', ['org:globex']);
    const other = await globex('knowledge_page', {
      op: 'write',
      scope: 'org:globex',
      name: 'Log',
      key: 'log',
      body: 'x',
      sequence: { orderBy: 'timeline' },
    });
    await globex('knowledge_sequence', { op: 'append', in: other.page.ref, type: 'payroll', body: 'globex payroll' });
    expect(bodies(await globex('knowledge_read', { page: other.page.ref }))).toEqual(['globex payroll']);
  });

  it('replaces a scope rule with a type rule naming the same principal, as a pattern or a literal', async () => {
    knowledge = build(
      declarations({
        'org:acme': {
          access: [{ principal: 'team:acme:finance', role: 'owner' }],
          itemTypeAccess: { payout: { access: [{ principal: 'admin:acme', role: 'viewer' }] } },
        },
      }),
    );
    const log = await incidentLog();
    // `admin:acme` binds the scope's `admin:$orgId` rule here, so the payout rule replaces its owner.
    await expect(
      as('adm', ADMIN)('knowledge_sequence', { op: 'append', in: log.ref, type: 'payout', body: 'x' }),
    ).rejects.toThrow(
      'Appending a "payout" item needs contributor on "payout" items in "org:acme"; this run has viewer there.',
    );
    // The refund rule `team:$orgId:finance` replaces the address's literal owner rule for finance.
    const mine = (await as('org', ORG)('knowledge_sequence', { op: 'append', in: log.ref, type: 'note', body: 'n' }))
      .item;
    await as('fin', FINANCE)('knowledge_sequence', { op: 'remove', item: mine.ref, version: 1 });
    await expect(
      as('fin2', FINANCE)('knowledge_sequence', { op: 'remove', item: log.refund.ref, version: 1 }),
    ).rejects.toThrow(/not found/i);
  });

  it('keeps belongsTo rules for a type a concrete address adds', async () => {
    knowledge = build(
      declarations({
        'resource:$resourceId': {
          access: [
            { principal: 'self', role: 'owner' },
            { principal: 'admin:$orgId', role: 'owner' },
          ],
          belongsTo: 'org:$orgId',
        },
        'resource:alice': { itemTypeAccess: { secret: { access: [] } } },
      }),
    );
    const alice = as('alice', ['org:acme', 'resource:alice']);
    const written = await alice('knowledge_page', {
      op: 'write',
      scope: 'resource:alice',
      name: 'Diary',
      key: 'diary',
      body: 'd',
      sequence: { orderBy: 'timeline' },
    });
    await alice('knowledge_sequence', { op: 'append', in: written.page.ref, type: 'secret', body: 'the secret' });
    expect(bodies(await as('adm', ADMIN)('knowledge_read', { page: written.page.ref }))).toEqual(['the secret']);
  });

  it('hides an unlisted sensitive type from all but owners of the scope, until a scope lists it', async () => {
    const schemas = {
      incidents: { types: { secret: { label: 'Secret', sensitive: true as const }, note: { label: 'Note' } } },
    };
    knowledge = build(declarations(), { propertySchemas: schemas });
    const log = await as('fin', FINANCE)('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Incident log',
      key: 'incident-log',
      body: 'x',
      sequence: { orderBy: 'timeline', itemSchema: 'incidents' },
    });
    await hostItem(log.page.id, 'imp/1', 'secret', 'the vault code');
    expect(bodies(await as('org', ORG)('knowledge_read', { page: log.page.ref }))).not.toContain('the vault code');
    expect(bodies(await as('adm', ADMIN)('knowledge_read', { page: log.page.ref }))).toContain('the vault code');
    // Editing the scope doesn't reach the type for writes either; owning it does.
    await expect(
      as('org', ORG)('knowledge_sequence', { op: 'append', in: log.page.ref, type: 'secret', body: 'leak' }),
    ).rejects.toThrow(/"secret" item/);
    await as('adm', ADMIN)('knowledge_sequence', { op: 'append', in: log.page.ref, type: 'secret', body: 'rotated' });
    expect(bodies(await as('adm', ADMIN)('knowledge_read', { page: log.page.ref }))).toContain('rotated');
    const base = declarations()['org:$orgId']!;
    knowledge = build(
      declarations({
        'org:$orgId': {
          ...base,
          itemTypeAccess: {
            secret: { inheritAccess: false, access: [{ principal: 'team:$orgId:finance', role: 'viewer' }] },
          },
        },
      }),
      { propertySchemas: schemas },
    );
    expect(bodies(await as('fin', FINANCE)('knowledge_read', { page: log.page.ref }))).toContain('the vault code');
    expect(bodies(await as('adm', ADMIN)('knowledge_read', { page: log.page.ref }))).not.toContain('the vault code');
  });

  it('shows in the held-scopes signal the types a run reads but cannot write, and those it writes beyond its role', async () => {
    await incidentLog();
    const scope = async (held: string[], address: string) =>
      (await knowledge.__heldScopes(agentRunContext('x', held) as never)).find(entry => entry.address === address);
    expect(await scope(ORG, 'org:acme')).toEqual({
      address: 'org:acme',
      role: 'editor',
      readOnlyItemTypes: ['refund'],
    });
    expect(await scope(FINANCE, 'org:acme')).toEqual({ address: 'org:acme', role: 'editor' });
    expect(await scope(ADMIN, 'admin:acme')).toEqual({ address: 'admin:acme', role: 'owner' });
    // Members who only view the scope but may post questions.
    knowledge = build(
      declarations({
        'org:$orgId': {
          access: [{ principal: 'self', role: 'viewer' }],
          itemTypeAccess: { question: { access: [{ principal: 'self', role: 'contributor' }] } },
        },
      }),
    );
    expect(await scope(ORG, 'org:acme')).toEqual({
      address: 'org:acme',
      role: 'viewer',
      writableItemTypes: ['question'],
    });
  });

  it('carries hidden types in the read scope, so store reads with only that read hide them', async () => {
    const log = await incidentLog();
    const org = await readFor(ORG);
    expect(await sequences.getItem({ sequenceId: log.id, id: log.salaryId, read: org })).toBeNull();
    expect((await sequences.searchItems({ query: 'checkout', read: org, limit: 10 })).map(i => i.body).sort()).toEqual([
      'checkout slow',
      'refunded checkout order 7',
    ]);
    const all = await sequences.listItems({ sequenceId: log.id, read: org, limit: 100 });
    const [summary] = await sequences.listSequenceSummaries({ pageIds: [log.id], read: org });
    expect(summary!.itemCount).toBe(all.items.length);
    expect(all.items).toHaveLength(2);
  });

  it('drops links to an item of a hidden type in item links and page totals', async () => {
    const log = await incidentLog();
    const salaryRef = `${log.ref}@${log.salaryId}`;
    const hr = as('hr', HR);
    const memo = await hr('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Memo',
      key: 'memo',
      body: `See [[${log.note.ref}]] and [[${salaryRef}]].`,
    });
    const id = (ref: string) => ref.split('@').at(-1)!;
    const linked = async (principals: string[]) => {
      const read = await readFor(principals);
      return (await store.listItemLinkWindow({ pageId: log.id, itemIds: [id(log.note.ref), log.salaryId], read }))
        .filter(window => window.in.edges.length > 0)
        .map(window => window.itemId)
        .sort();
    };
    expect(await linked(HR)).toEqual([id(log.note.ref), log.salaryId].sort());
    expect(await linked(ORG)).toEqual([id(log.note.ref)]);
    expect(JSON.stringify(await as('org', ORG)('knowledge_read', { page: memo.page.ref }))).not.toContain(
      'checkout raise for pat',
    );
  });
});
