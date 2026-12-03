import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@libsql/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { LIBSQL_SEQUENCE_ITEM_CHUNK } from './sequences';
import { KnowledgeLibSQL } from '.';

const dir = mkdtempSync(join(tmpdir(), 'knowledge-sequence-batch-'));
const client = createClient({ url: `file:${join(dir, 'knowledge.db')}` });
const store = new KnowledgeLibSQL({ client });
const provenance = { author: 'alex' };

let scopeId = '';

beforeAll(async () => {
  await store.init();
  const { scope } = await store.materializeScope({
    address: 'org:acme',
    declaration: 'org:$orgId',
    name: 'Acme',
    provenance,
  });
  scopeId = scope.id;
});
afterAll(() => {
  client.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Statements run on write transactions. */
async function statementsFor(write: () => Promise<unknown>): Promise<number> {
  let count = 0;
  const open = client.transaction.bind(client);
  const transaction = vi.spyOn(client, 'transaction').mockImplementation(async mode => {
    const tx = await open(mode);
    const execute = tx.execute.bind(tx);
    tx.execute = (statement => {
      count++;
      return execute(statement);
    }) as typeof tx.execute;
    return tx;
  });
  try {
    await write();
    return count;
  } finally {
    transaction.mockRestore();
  }
}

async function sequence(key: string) {
  const page = await store.createPage({ parentId: scopeId, key, name: key, provenance });
  await store.sequences!.markSequence({ pageId: page.id });
  return page.id;
}

const items = (n: number, label: string) =>
  Array.from({ length: n }, (_, i) => ({
    resolvedSchema: null,
    externalId: `${label}-${i}`,
    occurredAt: new Date(1_700_000_000_000 + i),
    body: `message ${i}`,
    writtenBy: 'slack',
  }));

describe('LibSQL sequence encoding', () => {
  it('logs only stored items when a report-mode batch also refuses an item', async () => {
    const sequenceId = await sequence('mixed-activity');
    const bad = { ...items(1, 'bad')[0]!, body: 'a\u0000b' };
    const results = await store.sequences!.upsertItems({
      sequenceId,
      refusals: 'report',
      activity: provenance,
      items: [bad, ...items(1, 'good')],
    });
    expect(results.map(result => result.status)).toEqual(['refused', 'created']);
    const activity = async () =>
      (await store.listPageActivity({ read: 'all', pageId: sequenceId })).events.filter(
        event => event.action === 'sequence-updated',
      );
    expect(await activity()).toHaveLength(1);
    const refused = await store.sequences!.upsertItems({
      sequenceId,
      refusals: 'report',
      activity: provenance,
      items: [bad],
    });
    expect(refused.map(result => result.status)).toEqual(['refused']);
    expect(await activity()).toHaveLength(1);
    expect(
      (await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 })).items.map(item => item.externalId),
    ).toEqual(['good-0']);
  });

  it.each(['property', 'array-property', 'link-title'])(
    'refuses NUL in derived search text from %s without changing a stored item',
    async source => {
      const sequenceId = await sequence(`derived-nul-${source}`);
      const original = items(1, 'derived')[0]!;
      await store.sequences!.upsertItems({ sequenceId, items: [original] });
      const changed = {
        ...original,
        ...(source === 'link-title'
          ? { links: [{ url: 'https://example.com', title: 'before\u0000needle' }] }
          : { properties: { value: source === 'property' ? 'before\u0000needle' : ['before\u0000needle'] } }),
      };
      const result = await store.sequences!.upsertItems({
        sequenceId,
        refusals: 'report',
        items: [changed, ...items(1, 'sibling')],
      });
      expect(result.map(item => item.status)).toEqual(['refused', 'created']);
      const rows = async () => (await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 })).items;
      expect((await rows()).find(row => row.externalId === original.externalId)?.version).toBe(1);
      await expect(
        store.sequences!.upsertItems({ sequenceId, items: [...items(1, 'rollback'), changed] }),
      ).rejects.toMatchObject({ name: 'KnowledgeSequenceItemInvalidError', field: 'searchText' });
      expect((await rows()).map(row => row.externalId)).not.toContain('rollback-0');
    },
  );

  it.each(['sourceId', 'name'] as const)('refuses NUL in author.%s without changing the stored author', async field => {
    const sequenceId = await sequence(`nul-author-${field}`);
    const item = { ...items(1, 'author')[0]!, author: { sourceId: 'slack', name: 'Alex' } };
    await store.sequences!.upsertItems({ sequenceId, items: [item] });
    const results = await store.sequences!.upsertItems({
      sequenceId,
      refusals: 'report',
      items: [{ ...item, author: { ...item.author, [field]: 'a\u0000b' } }, ...items(1, 'valid-author')],
    });
    expect(results.map(result => result.status)).toEqual(['refused', 'created']);
    const stored = await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 });
    expect(stored.items.find(row => row.externalId === item.externalId)?.author).toEqual(item.author);
  });

  it('refuses NUL text without truncating it and keeps valid report-mode siblings', async () => {
    const sequenceId = await sequence('nul-report');
    const input = items(3, 'nul');
    input[1]!.body = 'a\u0000b';
    const results = await store.sequences!.upsertItems({ sequenceId, items: input, refusals: 'report' });
    expect(results.map(result => result.status)).toEqual(['created', 'refused', 'created']);
    expect(
      (await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 })).items.map(item => item.body),
    ).toEqual(['message 2', 'message 0']);
  });

  it('rolls back valid siblings when NUL text is refused in default throw mode', async () => {
    const sequenceId = await sequence('nul-throw');
    const input = items(3, 'nul');
    input[1]!.body = 'a\u0000b';
    await expect(store.sequences!.upsertItems({ sequenceId, items: input })).rejects.toMatchObject({
      name: 'KnowledgeSequenceItemInvalidError',
      field: 'body',
    });
    expect((await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 })).items).toEqual([]);
  });
});

/** The sequence read, then one read and one write per chunk. */
const formula = (n: number) => 1 + 2 * Math.ceil(n / LIBSQL_SEQUENCE_ITEM_CHUNK);

describe('LibSQL bulk sequence item writes', () => {
  it('derives its chunk from the 999-parameter floor and binds a full chunk', async () => {
    expect(LIBSQL_SEQUENCE_ITEM_CHUNK).toBe(52);
    const sequenceId = await sequence('full-chunk');
    const statements = await statementsFor(() =>
      store.sequences!.upsertItems({ sequenceId, items: items(LIBSQL_SEQUENCE_ITEM_CHUNK, 'full') }),
    );
    expect(statements).toBe(3);
  });

  it.each([LIBSQL_SEQUENCE_ITEM_CHUNK - 1, LIBSQL_SEQUENCE_ITEM_CHUNK, LIBSQL_SEQUENCE_ITEM_CHUNK + 1])(
    'writes %i items in the statements the formula gives',
    async n => {
      const sequenceId = await sequence(`edge-${n}`);
      const statements = await statementsFor(() => store.sequences!.upsertItems({ sequenceId, items: items(n, 'e') }));
      expect(statements).toBe(formula(n));
      const page = await store.sequences!.listItems({ sequenceId, read: 'all', limit: 100 });
      expect(page.items).toHaveLength(Math.min(n, 100));
    },
  );

  it('writes 200 and 500 items in the formula, where one at a time costs a statement set per item', async () => {
    for (const n of [200, 500]) {
      const sequenceId = await sequence(`bulk-${n}`);
      const statements = await statementsFor(() => store.sequences!.upsertItems({ sequenceId, items: items(n, 'b') }));
      expect(statements).toBe(formula(n));
    }
    expect(formula(200)).toBe(9);
    expect(formula(500)).toBe(21);

    const sequenceId = await sequence('one-at-a-time');
    const single = await statementsFor(async () => {
      for (const item of items(200, 's')) await store.sequences!.upsertItem({ sequenceId, ...item });
    });
    expect(single).toBeGreaterThan(formula(200) * 10);
  });

  it('removes 200 items in the formula', async () => {
    const sequenceId = await sequence('remove');
    await store.sequences!.upsertItems({ sequenceId, items: items(200, 'r') });
    const statements = await statementsFor(() =>
      store.sequences!.removeItems({
        sequenceId,
        items: items(200, 'r').map(({ externalId }) => ({ externalId, writtenBy: 'slack' })),
      }),
    );
    expect(statements).toBe(formula(200));
  });
});

describe('LibSQL bulk sequence item writes on a position sequence', () => {
  async function positioned(key: string) {
    const page = await store.createPage({ parentId: scopeId, key, name: key, provenance });
    await store.sequences!.markSequence({ pageId: page.id, orderBy: 'position' });
    return page.id;
  }
  const step = (n: number, label: string, place: (i: number) => object) =>
    Array.from({ length: n }, (_, i) => ({
      resolvedSchema: null,
      externalId: `${label}-${i}`,
      body: `step ${i}`,
      writtenBy: 'notion',
      ...place(i),
    }));

  it('keeps one anchor bounded after 78 adjacent stored neighbours move', async () => {
    const bulk = await positioned('moved-neighbours-bulk');
    const single = await positioned('moved-neighbours-single');
    const seed = step(80, 'base', i => ({ position: `a${String(i).padStart(4, '0')}1` }));
    for (const sequenceId of [bulk, single]) await store.sequences!.upsertItems({ sequenceId, items: seed });
    const moves = step(78, 'base', i => ({
      externalId: `base-${i + 1}`,
      position: `b${String(i).padStart(4, '0')}1`,
    }));
    const insert = { resolvedSchema: null, externalId: 'new', body: 'new', writtenBy: 'notion', after: 'base-0' };
    const writes = [...moves, insert];
    for (const item of writes) await store.sequences!.upsertItem({ sequenceId: single, ...item });
    const statements = await statementsFor(() => store.sequences!.upsertItems({ sequenceId: bulk, items: writes }));
    const result = async (sequenceId: string) =>
      (await store.sequences!.listItems({ sequenceId, read: 'all', limit: 100 })).items.map(item => ({
        externalId: item.externalId,
        position: item.position,
      }));
    expect(await result(bulk)).toEqual(await result(single));
    // Chunked item reads/writes, holders, and the grouped neighbour lookup plus one fallback.
    expect(statements).toBeLessThanOrEqual(formula(writes.length + 1) + 3);
  });

  it('places 200 items at explicit keys in the formula plus one holders read', async () => {
    const sequenceId = await positioned('explicit');
    const key = (i: number) => `a${String(i).padStart(4, '0')}1`;
    const statements = await statementsFor(() =>
      store.sequences!.upsertItems({ sequenceId, items: step(200, 'x', i => ({ position: key(i) })) }),
    );
    expect(statements).toBe(formula(200) + 1);
  });

  it('places 200 appended items in the formula plus one last-position read', async () => {
    const sequenceId = await positioned('append');
    const statements = await statementsFor(() =>
      store.sequences!.upsertItems({ sequenceId, items: step(200, 'p', () => ({})) }),
    );
    expect(statements).toBe(formula(200) + 1);
  });

  it('places 200 items after anchors with one grouped neighbour read, however they chain', async () => {
    const sequenceId = await positioned('anchors');
    await store.sequences!.upsertItems({ sequenceId, items: step(3, 'base', () => ({})) });
    // Each after the one before it in the call, and every tenth after a stored item.
    const items = step(200, 'a', i => ({ after: i % 10 === 0 ? `base-${(i / 10) % 3}` : `a-${i - 1}` }));
    const statements = await statementsFor(() => store.sequences!.upsertItems({ sequenceId, items }));
    // The item read also fetches the 3 stored anchors (203 ids); then one grouped neighbour read for them all.
    expect(statements).toBe(
      1 + Math.ceil(203 / LIBSQL_SEQUENCE_ITEM_CHUNK) + Math.ceil(200 / LIBSQL_SEQUENCE_ITEM_CHUNK) + 1,
    );
    const read = await store.sequences!.listItems({ sequenceId, read: 'all', limit: 100 });
    const order = read.items.map(item => item.externalId);
    // base-0, then a-0..a-9 chained, then the chains anchored on base-0 again (a-30.., a-60..) land right after it.
    expect(order[0]).toBe('base-0');
    expect(order.indexOf('a-1')).toBe(order.indexOf('a-0') + 1);
    expect(new Set(read.items.map(item => item.position)).size).toBe(read.items.length);
  });
});
