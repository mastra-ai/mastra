import { beforeEach, describe, expect, it, vi } from 'vitest';
import { standardSchemaToJSONSchema } from '../../schema';
import type { KnowledgeStorage, KnowledgeSequencesStorage } from '../../storage/domains/knowledge';
import {
  KNOWLEDGE_SEQUENCE_POSITION,
  MAX_KNOWLEDGE_SEQUENCE_ITEM_LINKS,
  MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE,
} from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';
import { refreshKnowledgeLinksTo } from '../links';
import { KnowledgeSchemaRuntime } from '../schema-runtime';
import { agentRunContext } from './agent-run-context';

type Result = Record<string, any>;

describe('knowledge_sequence: agents write their own items', () => {
  let storage: InMemoryStore;
  let store: KnowledgeStorage;
  let sequences: KnowledgeSequencesStorage;
  let knowledge: Knowledge;

  const toolsOf = (k: Knowledge) => k.createTools();
  const propertiesOf = (tool: string) =>
    (
      standardSchemaToJSONSchema(toolsOf(knowledge)[tool]!.inputSchema as never, { io: 'input' }) as {
        properties: Record<string, { properties?: Record<string, unknown> }>;
      }
    ).properties;
  const as = (agentId: string | undefined, held: string[], k = knowledge) => {
    const tools = toolsOf(k);
    return async (tool: string, input: Record<string, unknown>): Promise<Result> => {
      const context = agentRunContext(agentId ?? 'unused', held) as Record<string, any>;
      if (agentId === undefined) delete context.agent.agentId;
      return (await tools[tool]!.execute!(input as never, context as never)) as Result;
    };
  };
  const sam = () => as('sam', ['org:acme', 'resource:u-acme']);
  const pat = () => as('pat', ['org:acme', 'resource:u-acme']);

  async function sequence(name: string, orderBy: 'timeline' | 'position' = 'timeline', scope = 'org:acme') {
    const written = await sam()('knowledge_page', { op: 'write', scope, name, body: `The ${name} log.` });
    await sequences.markSequence({ pageId: written.page.id, orderBy });
    return { id: written.page.id as string, ref: written.page.ref as string };
  }
  const events = async (pageId: string) =>
    (await store.listPageActivity({ read: 'all' as never, pageId })).events.filter(
      event => event.action === 'sequence-updated',
    );

  beforeEach(async () => {
    storage = new InMemoryStore();
    store = (await storage.getStore('knowledge'))!;
    sequences = store.sequences!;
    knowledge = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), tools: true });
    (knowledge as any).logger = { warn() {}, debug() {}, info() {}, error() {} };
  });

  it('appends an item owned by the agent, under a minted id, and reads it back', async () => {
    const log = await sequence('Deploys');
    const appended = await sam()('knowledge_sequence', {
      op: 'append',
      in: log.ref,
      title: 'Shipped v2',
      body: 'All green.',
    });
    expect(appended.item).toMatchObject({ title: 'Shipped v2', body: 'All green.', version: 1 });
    expect(appended.item.ref).toMatch(new RegExp(`^${log.ref}@[0-9A-Z]{26}$`));

    const [stored] = (await sequences.listItems({ sequenceId: log.id, read: 'all' as never, limit: 10 })).items;
    expect(stored!.writtenBy).toBe('agent:sam');
    expect(stored!.externalId).toMatch(/^agent:sam\/[0-9A-Z]{26}$/);

    const read = await sam()('knowledge_read', { page: appended.item.ref });
    expect(read.item).toMatchObject({ ref: appended.item.ref, title: 'Shipped v2', version: 1 });
  });

  it('states the item title, link title, link count and position limits Core enforces', () => {
    const properties = propertiesOf('knowledge_sequence') as Record<string, any>;
    expect(properties.title).toMatchObject({ maxLength: MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE });
    expect(properties.title.description).toContain(`at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE} UTF-16 code units`);
    expect(properties.links).toMatchObject({ maxItems: MAX_KNOWLEDGE_SEQUENCE_ITEM_LINKS });
    expect(properties.links.items.properties.title).toMatchObject({ maxLength: MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE });
    expect(properties.links.description).toContain(`at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE} UTF-16 code units`);
    expect(properties.position).toMatchObject({ pattern: KNOWLEDGE_SEQUENCE_POSITION.source });
  });

  it('refuses an over-long title at the tool boundary', async () => {
    const log = await sequence('Deploys');
    const result = await sam()('knowledge_sequence', {
      op: 'append',
      in: log.ref,
      title: 'x'.repeat(MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE + 1),
    });
    expect(result).toMatchObject({ error: true });
    expect((await sequences.listItems({ sequenceId: log.id, read: 'all' as never, limit: 10 })).items).toHaveLength(0);
  });

  it('measures both title fields in UTF-16 code units, as storage does', async () => {
    const log = await sequence('Deploys');
    const fits = '😀'.repeat(MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE / 2);
    const over = '😀'.repeat(MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE / 2 + 1);
    expect([fits.length, [...over].length]).toEqual([MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE, 151]);
    const url = 'https://example.com';

    const accepted = await sam()('knowledge_sequence', {
      op: 'append',
      in: log.ref,
      title: fits,
      links: [{ url, title: fits }],
    });
    expect(accepted.error).toBeUndefined();
    expect(accepted.item.title).toBe(fits);

    for (const input of [{ title: over }, { links: [{ url, title: over }] }]) {
      const refused = await sam()('knowledge_sequence', { op: 'append', in: log.ref, ...input });
      expect(refused).toMatchObject({ error: true });
      expect(refused.message).toContain(`at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE} UTF-16 code units`);
    }
    expect((await sequences.listItems({ sequenceId: log.id, read: 'all' as never, limit: 10 })).items).toHaveLength(1);
  });

  it('attributes activity to each host caller without transferring agent ownership', async () => {
    const log = await sequence('Deploys');
    const write = async (author: string, input: Record<string, unknown>) => {
      const tool = knowledge.createTools({ author }).knowledge_sequence!;
      return (await tool.execute!(input as never, agentRunContext('sam', ['org:acme']) as never)) as Result;
    };
    const first = 'user:alex via client:one';
    const second = 'user:lee via client:two';
    const { item } = await write(first, { op: 'append', in: log.ref, body: 'first' });
    const edited = await write(second, { op: 'edit', item: item.ref, version: item.version, body: 'second' });
    const [stored] = (await sequences.listItems({ sequenceId: log.id, read: 'all' as never, limit: 10 })).items;
    expect(stored!.writtenBy).toBe('agent:sam');
    expect(stored!.externalId).toMatch(/^agent:sam\//);
    await write(first, { op: 'remove', item: item.ref, version: edited.item.version });
    expect((await events(log.id)).map(event => event.provenance.author).sort()).toEqual([first, first, second]);
  });

  it('edits and removes an item with only the version a read returned', async () => {
    const log = await sequence('Deploys');
    await sam()('knowledge_sequence', { op: 'append', in: log.ref, body: 'first' });
    const [listed] = (await sam()('knowledge_read', { page: log.ref })).sequence.items;
    expect(listed.version).toBe(1);
    const edited = await sam()('knowledge_sequence', {
      op: 'edit',
      item: listed.ref,
      version: listed.version,
      body: 'second',
    });
    const direct = (await sam()('knowledge_read', { page: listed.ref })).item;
    expect(direct).toMatchObject({ body: 'second', version: edited.item.version });
    expect(await sam()('knowledge_sequence', { op: 'remove', item: direct.ref, version: direct.version })).toEqual({
      removed: direct.ref,
    });
  });

  it('indexes [[links]] in the item body on append and edit', async () => {
    const log = await sequence('Deploys');
    const runbook = (await sam()('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Runbook', body: 'Steps.' }))
      .page;
    const rota = (await sam()('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Rota', body: 'Who.' })).page;
    const into = async (pageId: string) =>
      (await store.listPageLinks({ pageIds: [pageId], read: 'all' as never, direction: 'in' })).map(link => [
        link.fromPageId,
        link.kind,
      ]);
    const { item } = await sam()('knowledge_sequence', { op: 'append', in: log.ref, body: 'see [[Runbook]]' });
    expect(await into(runbook.id)).toEqual([[log.id, 'body']]);
    await sam()('knowledge_sequence', { op: 'edit', item: item.ref, version: item.version, body: 'ask [[Rota]]' });
    expect(await into(runbook.id)).toEqual([]);
    expect(await into(rota.id)).toEqual([[log.id, 'body']]);
  });

  it.each(['append', 'edit'])('returns the saved item when the link refresh after it fails (%s)', async op => {
    const log = await sequence('Deploys');
    const previous =
      op === 'edit' ? (await sam()('knowledge_sequence', { op: 'append', in: log.ref, body: 'initial' })).item : null;
    const warnings: string[] = [];
    (knowledge as any).logger = {
      warn: (message: string) => warnings.push(message),
      debug() {},
      info() {},
      error() {},
    };
    // The item and its first links commit inside the transaction; only the refresh after it fails.
    sequences.replaceItemLinks = async () => {
      throw new Error('store went away');
    };
    const written =
      op === 'append'
        ? await sam()('knowledge_sequence', { op: 'append', in: log.ref, body: 'see [[Runbook]]' })
        : await sam()('knowledge_sequence', {
            op: 'edit',
            item: previous.ref,
            version: previous.version,
            body: 'see [[Runbook]]',
          });
    expect(written.item).toMatchObject({ body: 'see [[Runbook]]' });
    expect(written.warning).toContain('knowledge.reindexLinks()');
    expect(warnings.some(message => message.includes('knowledge.reindexLinks()'))).toBe(true);
  });

  it.each(['append', 'edit'])('reconciles links when a target renames before the item publishes (%s)', async op => {
    const log = await sequence('Deploys');
    const runbook = (await sam()('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Runbook', body: 'Steps.' }))
      .page;
    const previous =
      op === 'edit' ? (await sam()('knowledge_sequence', { op: 'append', in: log.ref, body: 'initial' })).item : null;
    const transaction = store.transaction.bind(store);
    store.transaction = async fn => {
      store.transaction = transaction;
      const target = (await store.getPage({ id: runbook.id, read: 'all' }))!;
      const renamed = await store.updatePage({
        id: target.id,
        expectedVersion: target.version,
        name: 'Renamed',
        provenance: { author: 'user:alex' },
      });
      await refreshKnowledgeLinksTo(store, [renamed]);
      return transaction(fn);
    };
    await sam()('knowledge_sequence', {
      op,
      ...(previous ? { item: previous.ref, version: previous.version } : { in: log.ref }),
      body: 'see [[Runbook]]',
    });
    expect(await store.listPageLinks({ pageIds: [runbook.id], read: 'all', direction: 'in' })).toEqual([]);
  });

  it('refuses a write when the sequence page moves to another scope after the role check', async () => {
    const mine = await sequence('Private log', 'timeline', 'resource:u-acme');
    const [org] = await store.getScopesByAddress(['org:acme']);
    const getSequence = sequences.getSequence.bind(sequences);
    let moved = false;
    // The tool reads the sequence after resolving the page and before checking its role on the
    // page's scope: moving the page here makes that check use the scope it just left.
    sequences.getSequence = async input => {
      const found = await getSequence(input);
      if (!moved && found) {
        moved = true;
        const page = (await store.getPage({ id: mine.id, read: 'all' as never }))!;
        await store.movePage({
          id: page.id,
          expectedVersion: page.version,
          parentId: org!.id,
          provenance: { author: 'x' },
        });
      }
      return found;
    };
    await expect(sam()('knowledge_sequence', { op: 'append', in: mine.id, body: 'x' })).rejects.toThrow(
      /moved or was removed/,
    );
    sequences.getSequence = getSequence;
    expect((await sequences.listItems({ sequenceId: mine.id, read: 'all' as never, limit: 10 })).items).toEqual([]);
  });

  it('refuses an edit when the item stops being the agent’s between the ownership check and the write', async () => {
    const log = await sequence('Deploys');
    const { item } = await sam()('knowledge_sequence', { op: 'append', in: log.ref, body: 'mine' });
    const getItem = sequences.getItem.bind(sequences);
    let taken = false;
    // An importer rewrites the record right after the tool read it and checked who wrote it.
    sequences.getItem = async input => {
      const found = await getItem(input);
      if (!taken && found) {
        taken = true;
        await sequences.upsertItem({
          sequenceId: log.id,
          externalId: item.externalId,
          occurredAt: new Date(item.occurredAt),
          editedAt: new Date(Date.now() + 1000),
          body: 'imported',
          writtenBy: 'importer:slack',
          resolvedSchema: null,
        });
      }
      return found;
    };
    await expect(
      sam()('knowledge_sequence', { op: 'edit', item: item.ref, version: 2, body: 'hijack' }),
    ).rejects.toThrow(/not found/i);
    sequences.getItem = getItem;
    const [stored] = (await sequences.listItems({ sequenceId: log.id, read: 'all' as never, limit: 10 })).items;
    expect(stored).toMatchObject({ writtenBy: 'importer:slack', body: 'imported', version: 2 });
  });

  it.each(['append', 'remove'] as const)('returns a current item ref after a same-scope move during %s', async op => {
    const written = await sam()('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Runbook',
      key: 'runbook',
      body: 'x',
    });
    await sequences.markSequence({ pageId: written.page.id, orderBy: 'position' });
    const list = { id: written.page.id as string, ref: written.page.ref as string };
    expect(list.ref).toBe('org:acme#runbook');
    const folder = await sam()('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Ops',
      key: 'ops',
      body: 'x',
    });
    const first = (await sam()('knowledge_sequence', { op: 'append', in: list.ref, body: 'one' })).item;
    const getItem = sequences.getItem.bind(sequences);
    let moved = false;
    // The anchor lookup runs after the tool first resolved the page's path.
    sequences.getItem = async input => {
      const found = await getItem(input);
      if (!moved && found) {
        moved = true;
        const page = (await store.getPage({ id: list.id, read: 'all' as never }))!;
        await store.movePage({
          id: page.id,
          expectedVersion: page.version,
          parentId: folder.page.id,
          provenance: { author: 'x' },
        });
      }
      return found;
    };
    const result = await sam()(
      'knowledge_sequence',
      op === 'append'
        ? { op, in: list.ref, body: 'two', after: first.ref }
        : { op, item: first.ref, version: first.version },
    );
    sequences.getItem = getItem;
    const returnedRef = op === 'append' ? result.item.ref : result.removed;
    expect(returnedRef).toBe(
      `org:acme#ops/runbook@${(op === 'append' ? result.item.ref : first.ref).split('@').at(-1)}`,
    );
    if (op === 'append')
      expect((await sam()('knowledge_read', { page: returnedRef })).item).toMatchObject({ body: 'two' });
  });

  it('writes nothing when the page ref for the response cannot be read', async () => {
    const log = await sequence('Deploys');
    const chains = vi.spyOn(store, 'getPageChains').mockRejectedValueOnce(new Error('read failed'));
    try {
      await expect(sam()('knowledge_sequence', { op: 'append', in: log.id, body: 'x' })).rejects.toThrow(/read failed/);
      expect(chains).toHaveBeenCalledOnce();
    } finally {
      chains.mockRestore();
    }
    expect((await sequences.listItems({ sequenceId: log.id, read: 'all' as never, limit: 10 })).items).toEqual([]);
  });

  it('tells onChange listeners about item writes that changed something, and nothing else', async () => {
    const log = await sequence('Deploys');
    const seen: Result[] = [];
    knowledge.onChange(event => seen.push(event));
    const { item } = await sam()('knowledge_sequence', { op: 'append', in: log.ref, body: 'a' });
    await expect(sam()('knowledge_sequence', { op: 'edit', item: item.ref, version: 9, body: 'b' })).rejects.toThrow();
    await sam()('knowledge_sequence', { op: 'edit', item: item.ref, version: 1, body: 'b' });
    await sam()('knowledge_sequence', { op: 'remove', item: item.ref, version: 2 });
    const id = item.ref.slice(item.ref.lastIndexOf('@') + 1);
    expect(
      seen.filter(event => event.kind === 'item').map(({ op, pageId, itemId }) => ({ op, pageId, itemId })),
    ).toEqual([
      { op: 'create', pageId: log.id, itemId: id },
      { op: 'update', pageId: log.id, itemId: id },
      { op: 'remove', pageId: log.id, itemId: id },
    ]);
  });

  it('stores an edit at the version it read, even after an edit stamped later by a skewed clock', async () => {
    const log = await sequence('Deploys');
    const { item } = await sam()('knowledge_sequence', { op: 'append', in: log.ref, body: 'a' });
    await sequences.upsertItem({
      sequenceId: log.id,
      externalId: item.externalId,
      occurredAt: new Date(item.occurredAt),
      editedAt: new Date(Date.now() + 60 * 60_000),
      body: 'from a fast clock',
      writtenBy: 'agent:sam',
      expectedVersion: 1,
      resolvedSchema: null,
    });
    const edited = await sam()('knowledge_sequence', { op: 'edit', item: item.ref, version: 2, body: 'mine now' });
    expect(edited.item).toMatchObject({ body: 'mine now', version: 3 });
  });

  it('edits and removes only its own items, with the version it read', async () => {
    const log = await sequence('Deploys');
    const { item } = await sam()('knowledge_sequence', { op: 'append', in: log.ref, body: 'first' });

    await expect(
      pat()('knowledge_sequence', { op: 'edit', item: item.ref, version: 1, body: 'hijack' }),
    ).rejects.toThrow(/not found/i);
    await expect(pat()('knowledge_sequence', { op: 'remove', item: item.ref, version: 1 })).rejects.toThrow(
      /not found/i,
    );

    const edited = await sam()('knowledge_sequence', { op: 'edit', item: item.ref, version: 1, body: 'second' });
    expect(edited.item).toMatchObject({ body: 'second', version: 2 });
    await expect(
      sam()('knowledge_sequence', { op: 'edit', item: item.ref, version: 1, body: 'stale' }),
    ).rejects.toThrow(/version 2/);
    const removed = await sam()('knowledge_sequence', { op: 'remove', item: item.ref, version: 2 });
    expect(removed).toMatchObject({ removed: item.ref });
  });

  it('never edits an importer item', async () => {
    const log = await sequence('general');
    await sequences.upsertItem({
      sequenceId: log.id,
      externalId: 'm1',
      occurredAt: new Date(),
      body: 'hi',
      writtenBy: 'importer:slack',
      resolvedSchema: null,
    });
    const read = await sam()('knowledge_read', { page: log.ref });
    const ref = read.sequence.items[0].ref;
    await expect(sam()('knowledge_sequence', { op: 'edit', item: ref, version: 1, body: 'x' })).rejects.toThrow(
      /not found/i,
    );
    await expect(sam()('knowledge_sequence', { op: 'remove', item: ref, version: 1 })).rejects.toThrow(/not found/i);
  });

  it.each(['2026-10-01T00:00:00Z', '2100-01-01T00:00:00Z'])(
    'accepts occurredAt %s and preserves it through edits and timeline reads',
    async occurredAt => {
      const log = await sequence('Deploys');
      const dates = [occurredAt, '2026-12-01T00:00:00Z'];
      for (const date of dates) {
        const { item } = await sam()('knowledge_sequence', {
          op: 'append',
          in: log.ref,
          body: 'event',
          occurredAt: date,
        });
        expect(item.occurredAt).toBe(new Date(date).toISOString());
        const edited = await sam()('knowledge_sequence', {
          op: 'edit',
          item: item.ref,
          version: item.version,
          body: 'edited',
        });
        expect(edited.item.occurredAt).toBe(item.occurredAt);
      }
      const read = await sam()('knowledge_read', { page: log.ref });
      expect(read.sequence.items.map((item: Result) => item.occurredAt)).toEqual(
        dates
          .map(date => new Date(date).toISOString())
          .sort()
          .reverse(),
      );
    },
  );

  it('preserves metadata from the version being edited after the preflight read goes stale', async () => {
    const log = await sequence('Deploys');
    const item = (await sam()('knowledge_sequence', { op: 'append', in: log.ref, body: 'first' })).item;
    const correctedTime = new Date(Date.now() - 60_000);
    const getItem = sequences.getItem.bind(sequences);
    let corrected = false;
    sequences.getItem = async input => {
      const found = await getItem(input);
      if (!corrected && found?.externalId === item.externalId) {
        corrected = true;
        await sequences.upsertItem({
          sequenceId: log.id,
          externalId: found.externalId,
          occurredAt: correctedTime,
          body: 'corrected',
          writtenBy: found.writtenBy,
          expectedVersion: found.version,
          resolvedSchema: null,
        });
      }
      return found;
    };
    const edited = await sam()('knowledge_sequence', { op: 'edit', item: item.ref, version: 2, body: 'edited' });
    sequences.getItem = getItem;
    expect(edited.item.version).toBe(3);
    const stored = await sequences.getItem({ sequenceId: log.id, id: item.ref.split('@')[1], read: 'all' as never });
    expect(stored).toMatchObject({ occurredAt: correctedTime, body: 'edited' });
  });

  it('tells the model that item ownership follows the agent id across runs', () => {
    expect(toolsOf(knowledge).knowledge_sequence!.description).toMatch(
      /items your agent id wrote, in any run that can still write the scope/,
    );
  });

  it('offers no reply link: items carry no parent', () => {
    expect(propertiesOf('knowledge_sequence')).not.toHaveProperty('parent');
  });

  it('declares timestamp syntax in the model-facing append schema', () => {
    const time = propertiesOf('knowledge_sequence').occurredAt as { pattern: string };
    expect(time.pattern).toBeTypeOf('string');
    const pattern = new RegExp(time.pattern);
    expect(pattern.test('tomorrow')).toBe(false);
    expect(pattern.test('2026-12-03T12:00:00Z')).toBe(true);
    expect(pattern.test('2026-12-03T12:00:00+01:00')).toBe(true);
  });

  it('needs contributor to append; an owner removes anyone’s item, logged as the owner', async () => {
    const log = await sequence('Deploys');
    const viewer = new Knowledge({ storage, scopes: knowledgeMemoryScopes({ orgRole: 'viewer' }), tools: true });
    await expect(
      as(
        'vic',
        ['org:acme', 'resource:u-acme'],
        viewer,
      )('knowledge_sequence', { op: 'append', in: log.ref, body: 'x' }),
    ).rejects.toThrow(/needs contributor/);

    // The resource scope makes its holder owner there.
    const mine = await sequence('Private log', 'timeline', 'resource:u-acme');
    const { item } = await sam()('knowledge_sequence', { op: 'append', in: mine.ref, body: 'mine' });
    const moderated = await pat()('knowledge_sequence', { op: 'remove', item: item.ref, version: 1 });
    expect(moderated).toMatchObject({ removed: item.ref });
    expect((await events(mine.id)).map(event => event.provenance.author)).toEqual(['agent:pat', 'agent:sam']);

    // On org:acme the run is an editor, not an owner: someone else's item stays not found.
    const { item: other } = await sam()('knowledge_sequence', { op: 'append', in: log.ref, body: 'org item' });
    await expect(pat()('knowledge_sequence', { op: 'remove', item: other.ref, version: 1 })).rejects.toThrow(
      /not found/i,
    );
  });

  it('refuses a malformed call before it starts a run or moves anything', async () => {
    const log = await sequence('Runbook', 'position');
    const fresh = as('sam', ['org:acme', 'resource:u-new']);
    await expect(
      fresh('knowledge_sequence', { op: 'edit', item: `${log.ref}@01ARZ3NDEKTSV4RRFFQ69G5FAV` }),
    ).rejects.toThrow(/needs item and version/);
    await expect(fresh('knowledge_sequence', { op: 'append', body: 'x' })).rejects.toThrow(/needs in/);
    expect(
      await fresh('knowledge_sequence', { op: 'append', in: log.ref, body: 'x', occurredAt: 'yesterday' }),
    ).toMatchObject({ error: true, message: expect.stringContaining('occurredAt') });
    expect(await store.getScopesByAddress(['resource:u-new'])).toEqual([]);

    await expect(
      sam()('knowledge_sequence', { op: 'append', in: log.ref, body: 'x', position: 'm', after: 'not a ref' }),
    ).rejects.toThrow(/at most one of position, after and before/);

    const [org] = await store.getScopesByAddress(['org:acme']);
    const mine = await sam()('knowledge_page', { op: 'write', scope: 'resource:u-acme', name: 'Notes', body: 'x' });
    await expect(
      sam()('knowledge_page', {
        op: 'move',
        page: mine.page.id,
        parent: 'org:acme',
        sequence: { orderBy: 'timeline' },
      }),
    ).rejects.toThrow(/only when creating/);
    expect((await store.getPage({ id: mine.page.id, read: 'all' as never }))!.scopeId).not.toBe(org!.id);
  });

  it('refuses a run without an agent id', async () => {
    const log = await sequence('Deploys');
    await expect(
      as(undefined, ['org:acme', 'resource:u-acme'])('knowledge_sequence', { op: 'append', in: log.ref, body: 'x' }),
    ).rejects.toThrow(/agent id/i);
  });

  it('places items on a position sequence', async () => {
    const steps = await sequence('Runbook', 'position');
    const one = (await sam()('knowledge_sequence', { op: 'append', in: steps.ref, title: 'one' })).item;
    await sam()('knowledge_sequence', { op: 'append', in: steps.ref, title: 'three' });
    await sam()('knowledge_sequence', { op: 'append', in: steps.ref, title: 'two', after: one.ref });
    const read = await sam()('knowledge_read', { page: steps.ref });
    expect(read.sequence.items.map((item: Result) => item.title)).toEqual(['one', 'two', 'three']);
  });

  it('logs one sequence-updated event per call that changed an item, none for refusals', async () => {
    const log = await sequence('Deploys');
    const { item } = await sam()('knowledge_sequence', { op: 'append', in: log.ref, body: 'a' });
    await expect(sam()('knowledge_sequence', { op: 'edit', item: item.ref, version: 9, body: 'b' })).rejects.toThrow();
    await expect(pat()('knowledge_sequence', { op: 'remove', item: item.ref, version: 1 })).rejects.toThrow();
    expect(await events(log.id)).toHaveLength(1);
    await sam()('knowledge_sequence', { op: 'edit', item: item.ref, version: 1, body: 'b' });
    expect(await events(log.id)).toHaveLength(2);
  });

  it('makes a new page a sequence, by order and an optional schema name, and appends to it', async () => {
    const made = await sam()('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Standups',
      body: 'Daily notes.',
      sequence: { orderBy: 'position' },
    });
    expect(await sequences.getSequence({ pageId: made.page.id })).toMatchObject({ orderBy: 'position' });
    const appended = await sam()('knowledge_sequence', { op: 'append', in: made.page.ref, title: 'Mon' });
    expect(appended.item.title).toBe('Mon');

    const typed = await sam()('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Typed',
      sequence: { orderBy: 'timeline', itemTypes: { deploy: { label: 'Deploy' } } },
    });
    expect(typed).toMatchObject({ error: true, message: expect.stringContaining('sequence') });
    await expect(
      sam()('knowledge_page', { op: 'write', page: made.page.ref, body: 'x', sequence: { orderBy: 'timeline' } }),
    ).rejects.toThrow(/only when creating/);
    expect(Object.keys(propertiesOf('knowledge_page').sequence!.properties!)).toEqual(['orderBy', 'itemSchema']);
  });

  it('refuses a page that is not a sequence, and takes no external id from the caller', async () => {
    await sam()('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Plain', body: 'Not a sequence.' });
    await expect(sam()('knowledge_sequence', { op: 'append', in: 'Plain', body: 'x' })).rejects.toThrow(
      /not a sequence/,
    );
    const properties = Object.keys(propertiesOf('knowledge_sequence'));
    expect(properties).toContain('in');
    expect(properties).not.toContain('externalId');
    expect(properties).not.toContain('writtenBy');
  });

  it('refuses forged id or writer fields at the tool boundary and mints both from the run', async () => {
    const log = await sequence('Forged');
    // execute validates its input before the handler runs, so forged ownership fields never reach it.
    const forged = await sam()('knowledge_sequence', {
      op: 'append',
      in: log.ref,
      body: 'mine',
      externalId: 'agent:pat/01ARZ3NDEKTSV4RRFFQ69G5FAV',
      writtenBy: 'agent:pat',
      author: 'agent:pat',
    });
    expect(forged).toMatchObject({ error: true, message: expect.stringMatching(/additional properties/) });
    expect((await sequences.listItems({ sequenceId: log.id, read: 'all' as never, limit: 10 })).items).toEqual([]);

    const appended = await sam()('knowledge_sequence', { op: 'append', in: log.ref, body: 'mine' });
    const [stored] = (await sequences.listItems({ sequenceId: log.id, read: 'all' as never, limit: 10 })).items;
    expect(stored!.externalId).toMatch(/^agent:sam\/[0-9A-Z]{26}$/);
    expect(stored!.writtenBy).toBe('agent:sam');
    expect(appended.item.externalId).toBe(stored!.externalId);
    await expect(
      pat()('knowledge_sequence', { op: 'edit', item: appended.item.ref, version: stored!.version, body: 'hijack' }),
    ).rejects.toThrow();
  });

  describe('with property schemas in config', () => {
    const deploys = {
      description: 'One deploy per item.',
      types: {
        deploy: {
          label: 'Deploy',
          propertiesSchema: {
            type: 'object' as const,
            properties: { env: { type: 'string' as const, enum: ['prod', 'staging'] } },
            required: ['env'],
          },
        },
      },
    };
    let withSchemas: Knowledge;
    beforeEach(() => {
      withSchemas = new Knowledge({
        storage,
        scopes: knowledgeMemoryScopes(),
        tools: true,
        propertySchemas: { deploys },
      });
      (withSchemas as any).logger = { warn() {}, debug() {}, info() {}, error() {} };
    });
    const samS = () => as('sam', ['org:acme', 'resource:u-acme'], withSchemas);

    it('creates a sequence naming a schema, and refuses an unknown name with no page written', async () => {
      const created = await samS()('knowledge_page', {
        op: 'write',
        scope: 'org:acme',
        name: 'Deploys',
        sequence: { orderBy: 'timeline', itemSchema: 'deploys' },
      });
      expect(await sequences.getSequence({ pageId: created.page.id })).toMatchObject({
        orderBy: 'timeline',
        itemSchema: 'deploys',
      });

      await expect(
        samS()('knowledge_page', {
          op: 'write',
          scope: 'org:acme',
          name: 'Builds',
          sequence: { orderBy: 'timeline', itemSchema: 'builds' },
        }),
      ).rejects.toThrow(/no property schema is named "builds".*deploys/i);
      await expect(samS()('knowledge_read', { page: 'org:acme#builds' })).rejects.toThrow();
      // A malformed name fails the tool's input schema.
      expect(
        await samS()('knowledge_page', {
          op: 'write',
          scope: 'org:acme',
          name: 'Bad',
          sequence: { orderBy: 'timeline', itemSchema: 'Not A Name' },
        }),
      ).toMatchObject({ error: true });
    });

    it('checks appends and edits against the named schema, naming the type and property', async () => {
      const created = await samS()('knowledge_page', {
        op: 'write',
        scope: 'org:acme',
        name: 'Deploys',
        sequence: { orderBy: 'timeline', itemSchema: 'deploys' },
      });
      const ref = created.page.ref as string;
      const { item } = await samS()('knowledge_sequence', {
        op: 'append',
        in: ref,
        type: 'deploy',
        properties: { env: 'prod' },
        title: 'v2',
      });
      await expect(
        samS()('knowledge_sequence', { op: 'append', in: ref, type: 'deploy', properties: { env: 'qa' }, title: 'v3' }),
      ).rejects.toThrow(/"env".*type "deploy"/);
      await expect(
        samS()('knowledge_sequence', {
          op: 'edit',
          item: item.ref,
          version: 1,
          type: 'deploy',
          properties: {},
          title: 'v2',
        }),
      ).rejects.toThrow(/"env".*type "deploy"/);
      // An undeclared type stays free-form.
      await samS()('knowledge_sequence', {
        op: 'append',
        in: ref,
        type: 'note',
        properties: { anything: 1 },
        body: 'x',
      });
    });

    it('reads the schema with the sequence, and refuses writes once config drops it', async () => {
      const created = await samS()('knowledge_page', {
        op: 'write',
        scope: 'org:acme',
        name: 'Deploys',
        sequence: { orderBy: 'timeline', itemSchema: 'deploys' },
      });
      const ref = created.page.ref as string;
      const read = await samS()('knowledge_read', { page: ref });
      expect(read.sequence).toMatchObject({
        orderBy: 'timeline',
        itemSchema: { name: 'deploys', resolved: deploys, schemaMissing: false },
      });

      // The same store under a Knowledge whose config no longer has the schema.
      const plain = as('sam', ['org:acme', 'resource:u-acme']);
      const gone = await plain('knowledge_read', { page: ref });
      expect(gone.sequence).toMatchObject({ itemSchema: { name: 'deploys', resolved: null, schemaMissing: true } });
      await expect(plain('knowledge_sequence', { op: 'append', in: ref, body: 'x' })).rejects.toThrow(
        /schema "deploys".*no longer/i,
      );
    });

    it('refuses a write when the sequence is redeclared to another schema during the call', async () => {
      const both = new Knowledge({
        storage,
        scopes: knowledgeMemoryScopes(),
        tools: true,
        propertySchemas: { deploys, loose: { description: 'Anything.' } },
      });
      (both as any).logger = { warn() {}, debug() {}, info() {}, error() {} };
      const write = as('sam', ['org:acme', 'resource:u-acme'], both);
      const created = await write('knowledge_page', {
        op: 'write',
        scope: 'org:acme',
        name: 'Deploys',
        sequence: { orderBy: 'timeline', itemSchema: 'loose' },
      });
      const schema = KnowledgeSchemaRuntime.prototype.schema;
      let redeclared = false;
      // Another writer points the sequence at the stricter schema once the tool has resolved the old one.
      KnowledgeSchemaRuntime.prototype.schema = async function (name) {
        const resolved = await schema.call(this, name);
        if (!redeclared) {
          redeclared = true;
          await sequences.markSequence({ pageId: created.page.id, orderBy: 'timeline', itemSchema: 'deploys' });
        }
        return resolved;
      };
      try {
        await expect(
          write('knowledge_sequence', {
            op: 'append',
            in: created.page.ref,
            type: 'deploy',
            title: 'v1',
            properties: {},
          }),
        ).rejects.toThrow(/schema changed/);
      } finally {
        KnowledgeSchemaRuntime.prototype.schema = schema;
      }
      expect(
        (await sequences.listItems({ sequenceId: created.page.id, read: 'all' as never, limit: 10 })).items,
      ).toEqual([]);
    });

    it('keeps items readable when the schema lookup fails, and keeps refusing writes', async () => {
      const created = await samS()('knowledge_page', {
        op: 'write',
        scope: 'org:acme',
        name: 'Deploys',
        sequence: { orderBy: 'timeline', itemSchema: 'deploys' },
      });
      const ref = created.page.ref as string;
      await samS()('knowledge_sequence', { op: 'append', in: ref, type: 'deploy', properties: { env: 'prod' } });
      const schema = KnowledgeSchemaRuntime.prototype.schema;
      KnowledgeSchemaRuntime.prototype.schema = async () => {
        throw new Error('schema store down');
      };
      try {
        const read = await samS()('knowledge_read', { page: ref });
        expect(read.sequence.itemSchema).toEqual({
          name: 'deploys',
          resolved: null,
          schemaMissing: false,
          schemaUnavailable: true,
        });
        expect(read.sequence.items).toHaveLength(1);
        await expect(
          samS()('knowledge_sequence', { op: 'append', in: ref, type: 'deploy', properties: { env: 'prod' } }),
        ).rejects.toThrow(/schema store down/);
      } finally {
        KnowledgeSchemaRuntime.prototype.schema = schema;
      }
    });
  });
});
