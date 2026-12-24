import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { connectionString as defaultConnectionString } from '../../test-utils';

import { PG_SEQUENCE_ITEM_CHUNK } from './sequences';
import { KnowledgePG } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
// Each run gets its own schema, so two runs against one database never drop each other's tables.
const schemaName = `knowledge_sequence_batch_${process.pid}_${Date.now().toString(36)}`;
const pool = new Pool({ connectionString });
const store = new KnowledgePG({ pool, schemaName });
const provenance = { author: 'alex' };

let scopeId = '';

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  await pool.query(`CREATE SCHEMA ${schemaName}`);
  await store.init();
  const { scope } = await store.materializeScope({
    address: 'org:acme',
    declaration: 'org:$orgId',
    name: 'Acme',
    provenance,
  });
  scopeId = scope.id;
});
afterAll(async () => {
  try {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  } finally {
    try {
      await pool.end();
    } finally {
      Client.prototype.query = query;
    }
  }
});

/** Statements sent to the database, BEGIN and COMMIT excluded. */
let sent: string[] | null = null;
const query = Client.prototype.query;
Client.prototype.query = function (this: Client, ...args: unknown[]) {
  sent?.push(typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text);
  return (query as (...a: unknown[]) => unknown).apply(this, args);
} as never;

async function statementsFor(write: () => Promise<unknown>): Promise<number> {
  sent = [];
  try {
    await write();
    return sent.filter(text => !/^\s*(BEGIN|COMMIT|ROLLBACK)\b/i.test(text)).length;
  } finally {
    sent = null;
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

/** The sequence lock, then one read and one write per chunk. */
const formula = (n: number) => 1 + 2 * Math.ceil(n / PG_SEQUENCE_ITEM_CHUNK);

describe('PostgreSQL bulk sequence item writes', () => {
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

  it.each(['append', 'position'] as const)(
    'bounds placement reads across dense %s refusal replans',
    async placement => {
      const page = await store.createPage({
        parentId: scopeId,
        key: `dense-position-${placement}`,
        name: placement,
        provenance,
      });
      const sequenceId = page.id;
      await store.sequences!.markSequence({ pageId: sequenceId, orderBy: 'position' });
      const input = items(41, 'position').map((item, index) => ({
        ...item,
        body: index < 40 ? 'bad\u0000body' : 'valid',
        ...(placement === 'position' ? { position: `${index.toString(36).padStart(3, '0')}1` } : {}),
      }));
      const count = await statementsFor(async () => {
        const results = await store.sequences!.upsertItems({ sequenceId, items: input, refusals: 'report' });
        expect(results.map(result => result.status)).toEqual([...Array(40).fill('refused'), 'created']);
      });
      console.log(`${placement} placement refusal statements: ${count}`);
      expect(count).toBeLessThanOrEqual(5);
      expect(
        (await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 })).items.map(item => item.externalId),
      ).toEqual(['position-40']);
    },
  );

  it.each(['after', 'before'] as const)('bounds neighbor reads across dense %s refusal replans', async side => {
    const page = await store.createPage({ parentId: scopeId, key: `dense-relative-${side}`, name: side, provenance });
    const sequenceId = page.id;
    await store.sequences!.markSequence({ pageId: sequenceId, orderBy: 'position' });
    await store.sequences!.upsertItems({ sequenceId, items: items(2, 'anchor') });
    const input = items(41, 'relative').map((item, index) => ({
      ...item,
      body: index < 40 ? 'bad\u0000body' : 'valid',
      [side]: 'anchor-0',
    }));
    const count = await statementsFor(async () => {
      const results = await store.sequences!.upsertItems({ sequenceId, items: input, refusals: 'report' });
      expect(results.map(result => result.status)).toEqual([...Array(40).fill('refused'), 'created']);
    });
    console.log(`${side} placement refusal statements: ${count}`);
    expect(count).toBeLessThanOrEqual(5);
    const rows = (await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 })).items;
    expect(rows.map(item => item.externalId)).toEqual(
      side === 'after' ? ['anchor-0', 'relative-40', 'anchor-1'] : ['relative-40', 'anchor-0', 'anchor-1'],
    );
  });

  it('reads each item once while replanning a dense batch of encoding refusals', async () => {
    const sequenceId = await sequence('dense-encoding-refusals');
    const input = items(40, 'dense').map(item => ({ ...item, body: 'bad\u0000body' }));
    input.push({ ...items(1, 'valid')[0]!, body: 'valid body' });
    const statements = await statementsFor(async () => {
      const results = await store.sequences!.upsertItems({ sequenceId, items: input, refusals: 'report' });
      expect(results.map(result => result.status)).toEqual([...Array(40).fill('refused'), 'created']);
    });
    console.log(`dense encoding refusal statements: ${statements}`);
    expect(statements).toBeLessThanOrEqual(4);
    expect(
      (await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 })).items.map(item => item.body),
    ).toEqual(['valid body']);
  });

  it('replans report-mode siblings without rows refused for PostgreSQL encoding', async () => {
    const sequenceId = await sequence('report-encoding');
    const input = items(5, 'report');
    input[0] = { ...input[0]!, body: 'bad\u0000body' };
    const results = await store.sequences!.upsertItems({
      sequenceId,
      refusals: 'report',
      items: [
        input[0]!,
        input[1]!,
        { ...input[2]!, externalId: input[0]!.externalId, properties: { emoji: '😀' } },
        { ...input[3]!, properties: { invalid: '\uD800' } },
        { ...input[4]!, properties: { literal: '\\u0000' } },
      ],
    });
    expect(results.map(result => result.status)).toEqual(['refused', 'created', 'created', 'refused', 'created']);
    const { items: stored } = await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 });
    expect(stored.map(item => item.externalId).sort()).toEqual(['report-0', 'report-1', 'report-4']);
    expect(stored.find(item => item.externalId === 'report-0')?.properties).toEqual({ emoji: '😀' });
  });
  it.each(['missing', 'deleted', 'repeated'] as const)(
    'bounds input reads for %s no-op removals with unstorable writers',
    async state => {
      const sequenceId = await sequence(`noop-${state}`);
      const rows = items(40, state).map(row => (state === 'repeated' ? { ...row, externalId: 'same-item' } : row));
      if (state !== 'missing') {
        await store.sequences!.upsertItems({ sequenceId, items: state === 'repeated' ? rows.slice(0, 1) : rows });
        if (state === 'deleted') await store.sequences!.removeItems({ sequenceId, items: rows });
      }
      let reads = 0;
      const input = rows.map((row, index) => ({
        get externalId() {
          reads++;
          return row.externalId;
        },
        writtenBy: state === 'repeated' && index === 0 ? 'slack' : 'bad\u0000writer',
      }));
      const statements = await statementsFor(async () => {
        const results = await store.sequences!.removeItems({ sequenceId, items: input });
        expect(results.map(result => result.status)).toEqual(
          state === 'repeated'
            ? ['removed', ...Array(39).fill('unchanged')]
            : Array(40).fill(state === 'missing' ? 'missing' : 'unchanged'),
        );
      });
      console.log(`${state} no-op removal input reads: ${reads}; SQL statements: ${statements}`);
      expect(reads).toBeLessThanOrEqual(40 * 6);
      const persisted = (
        await store.sequences!.listItems({ sequenceId, read: 'all', includeDeleted: true, limit: 100 })
      ).items;
      expect(persisted).toHaveLength(state === 'missing' ? 0 : state === 'repeated' ? 1 : 40);
      expect(persisted.every(item => item.writtenBy === 'slack' && item.deletedAt !== null)).toBe(true);
    },
  );

  it('caps its chunk at 100 rows, far under the 65,535-parameter limit', () => {
    expect(PG_SEQUENCE_ITEM_CHUNK).toBe(100);
  });

  it.each([PG_SEQUENCE_ITEM_CHUNK - 1, PG_SEQUENCE_ITEM_CHUNK, PG_SEQUENCE_ITEM_CHUNK + 1])(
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
    expect(formula(200)).toBe(5);
    expect(formula(500)).toBe(11);

    const sequenceId = await sequence('one-at-a-time');
    const single = await statementsFor(async () => {
      for (const item of items(200, 's')) await store.sequences!.upsertItem({ sequenceId, ...item });
    });
    expect(single).toBeGreaterThan(formula(200) * 10);
  });

  it('refuses a batch whose earlier mutation PostgreSQL could not store, even when a later one replaces it', async () => {
    const sequenceId = await sequence('nul-then-valid');
    const [first] = items(1, 'n');
    await expect(store.sequences!.upsertItem({ sequenceId, ...first!, body: 'a\u0000b' })).rejects.toThrow();
    for (const bad of [{ body: 'a\u0000b' }, { title: 'a\u0000b' }, { properties: { note: 'a\u0000b' } }]) {
      await expect(
        store.sequences!.upsertItems({
          sequenceId,
          items: [
            { ...first!, ...bad },
            { ...first!, body: 'fine' },
          ],
        }),
      ).rejects.toThrow();
    }
    const read = await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 });
    expect(read.items).toEqual([]);
  });

  it('refuses a batch whose earlier mutation holds a lone surrogate in JSON, even when a later one replaces it', async () => {
    const sequenceId = await sequence('surrogate-then-valid');
    const [first] = items(1, 'u');
    const lone = { properties: { note: 'a\ud800b' } };
    await expect(store.sequences!.upsertItem({ sequenceId, ...first!, ...lone })).rejects.toThrow();
    await expect(
      store.sequences!.upsertItems({
        sequenceId,
        items: [
          { ...first!, ...lone },
          { ...first!, body: 'fine' },
        ],
      }),
    ).rejects.toThrow();
    const read = await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 });
    expect(read.items).toEqual([]);
  });

  it('reports an earlier unstorable mutation before a later invalid-item refusal', async () => {
    const sequenceId = await sequence('nul-then-invalid');
    const [first, second] = items(2, 'o');
    const single = await store.sequences!.upsertItem({ sequenceId, ...first!, body: 'a\u0000b' }).catch(e => e);
    const batch = await store
      .sequences!.upsertItems({
        sequenceId,
        items: [
          { ...first!, body: 'a\u0000b' },
          { ...second!, title: 'two\nlines' },
        ],
      })
      .catch(e => e);
    expect(batch).toBeInstanceOf(Error);
    expect(batch.name).not.toBe('KnowledgeSequenceItemInvalidError');
    expect(batch.message).toBe(single.message);
    // Ordinary batches don't pay for it: the invalid item alone still refuses as invalid.
    const invalid = await store
      .sequences!.upsertItems({ sequenceId, items: [{ ...second!, title: 'two\nlines' }] })
      .catch(e => e);
    expect(invalid.name).toBe('KnowledgeSequenceItemInvalidError');
    const read = await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 });
    expect(read.items).toEqual([]);
  });

  // Text with a literal backslash-u escape is storable, but looks unstorable until PostgreSQL casts it.
  it.each([
    ['no unstorable mutation', -1],
    ['an unstorable mutation midway', 20],
  ] as const)(
    'checks a refused batch with %s in one pass, first refusal first, and writes nothing',
    async (_name, nulAt) => {
      const sequenceId = await sequence(`refused-suspects-${nulAt}`);
      const rows = items(41, `s${nulAt}`).map((row, i) => ({
        ...row,
        body: i === nulAt ? 'a\u0000b' : `C:\\u0000\\path ${i}`,
      }));
      rows[40] = { ...rows[40]!, title: 'two\nlines' };
      const expected =
        nulAt < 0
          ? 'KnowledgeSequenceItemInvalidError'
          : (await store.sequences!.upsertItem({ sequenceId, ...rows[nulAt]! }).catch(e => e)).message;
      let error: Error | undefined;
      const statements = await statementsFor(async () => {
        error = await store.sequences!.upsertItems({ sequenceId, items: rows }).catch(e => e);
      });
      expect(error).toBeInstanceOf(Error);
      expect(nulAt < 0 ? error!.name : error!.message).toBe(expected);
      // The lock, one items read, and at most one cast per suspect mutation: no replans.
      expect(statements).toBeLessThanOrEqual(2 + 40);
      const read = await store.sequences!.listItems({ sequenceId, read: 'all', includeDeleted: true, limit: 100 });
      expect(read.items).toEqual([]);
    },
  );

  it('reports an earlier invalid item before a later item or anchor ID PostgreSQL cannot bind', async () => {
    const sequenceId = await sequence('invalid-then-nul-id');
    const [first, second, third] = items(3, 'n');
    const invalid = { ...first!, title: 'two\nlines' };
    for (const later of [
      { ...second!, externalId: 'n\u0000id' },
      { ...third!, position: undefined, after: 'a\u0000id' },
    ]) {
      const batch = await store.sequences!.upsertItems({ sequenceId, items: [invalid, later] }).catch(e => e);
      expect(batch.name).toBe('KnowledgeSequenceItemInvalidError');
    }
    // Alone, the unbindable ID is still refused, by the driver's own error and not an aborted transaction.
    const alone = await store
      .sequences!.upsertItems({ sequenceId, items: [{ ...second!, externalId: 'n\u0000id' }] })
      .catch(e => e);
    expect(alone).toBeInstanceOf(Error);
    expect(alone.code).not.toBe('25P02');
    const read = await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 });
    expect(read.items).toEqual([]);
  });

  it('refuses a stamp scope ID PostgreSQL cannot bind as an invalid item', async () => {
    const sequenceId = await sequence('nul-stamp');
    const [first, second] = items(2, 's');
    const stamped = { ...second!, stampScopeIds: ['org\u0000x'] };
    const single = await store.sequences!.upsertItems({ sequenceId, items: [stamped] }).catch(e => e);
    expect(single).toMatchObject({ name: 'KnowledgeSequenceItemInvalidError', field: 'stampScopeIds' });
    // An earlier input error still wins over the later unbindable stamp.
    const invalid = { ...first!, title: 'two\nlines' };
    const batch = await store.sequences!.upsertItems({ sequenceId, items: [invalid, stamped] }).catch(e => e);
    expect(batch).toMatchObject({ name: 'KnowledgeSequenceItemInvalidError', field: 'title' });
    const read = await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 });
    expect(read.items).toEqual([]);
  });

  it.each(['page:reserved', 'bad\u0000id'])(
    'reports an earlier unstorable removal before %s without committing siblings',
    async laterId => {
      const sequenceId = await sequence(`remove-written-by-${laterId.startsWith('page:') ? 'reserved' : 'nul'}`);
      await store.sequences!.upsertItems({ sequenceId, items: items(2, 'kept') });
      const result = await store
        .sequences!.removeItems({
          sequenceId,
          items: [
            { externalId: 'kept-0', writtenBy: 'slack' },
            { externalId: 'kept-1', writtenBy: 'bad\u0000writer' },
            { externalId: laterId, writtenBy: 'slack' },
          ],
        })
        .catch(error => error);
      expect(result).toMatchObject({ name: 'KnowledgeSequenceItemInvalidError', field: 'writtenBy' });
      const read = await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 });
      expect(read.items).toHaveLength(2);
      expect(read.items.every(item => item.deletedAt === null && item.writtenBy === 'slack')).toBe(true);
      await expect(
        store.sequences!.removeItems({ sequenceId, items: [{ externalId: 'kept-1', writtenBy: 'slack' }] }),
      ).resolves.toMatchObject([{ status: 'removed' }]);
    },
  );

  it('reports the first removal refusal before a later NUL ID and leaves retries usable', async () => {
    const sequenceId = await sequence('remove-nul');
    await store.sequences!.upsertItems({ sequenceId, items: items(1, 'kept') });
    const result = await store
      .sequences!.removeItems({
        sequenceId,
        items: [
          { externalId: 'kept-0', writtenBy: 'slack' },
          { externalId: 'page:reserved', writtenBy: 'slack' },
          { externalId: 'bad\u0000id', writtenBy: 'slack' },
        ],
      })
      .catch(error => error);
    expect(result.name).toBe('KnowledgeSequencePageItemError');
    const bad = await store
      .sequences!.removeItems({
        sequenceId,
        items: [{ externalId: 'bad\u0000id', writtenBy: 'slack' }],
      })
      .catch(error => error);
    expect(bad.name).toBe('KnowledgeSequenceItemInvalidError');
    expect(bad.code).not.toBe('25P02');
    expect(
      (await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 })).items.map(item => item.externalId),
    ).toEqual(['kept-0']);
    expect(
      (await store.sequences!.removeItems({ sequenceId, items: [{ externalId: 'kept-0', writtenBy: 'slack' }] }))[0]!
        .status,
    ).toBe('removed');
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

describe('PostgreSQL bulk sequence item writes on a position sequence', () => {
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

  it.each([
    ['anchor', { after: 'base\u00000' }],
    ['position key', { position: 'a\u00001' }],
  ])('refuses a NUL in a placement %s in report mode and keeps siblings', async (_, placement) => {
    const sequenceId = await positioned(`nul-placement-${Object.keys(placement)[0]}`);
    await store.sequences!.upsertItems({ sequenceId, items: step(1, 'base', () => ({ position: 'a1' })) });
    const input = [
      ...step(1, 'one', () => ({})),
      { ...step(1, 'bad', () => ({}))[0]!, ...placement },
      ...step(1, 'two', () => ({})),
    ];
    const results = await store.sequences!.upsertItems({ sequenceId, items: input, refusals: 'report' });
    expect(results.map(result => result.status)).toEqual(['created', 'refused', 'created']);
  });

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
    expect(statements).toBe(1 + Math.ceil(203 / PG_SEQUENCE_ITEM_CHUNK) + Math.ceil(200 / PG_SEQUENCE_ITEM_CHUNK) + 1);
    const read = await store.sequences!.listItems({ sequenceId, read: 'all', limit: 100 });
    const order = read.items.map(item => item.externalId);
    // base-0, then a-0..a-9 chained, then the chains anchored on base-0 again (a-30.., a-60..) land right after it.
    expect(order[0]).toBe('base-0');
    expect(order.indexOf('a-1')).toBe(order.indexOf('a-0') + 1);
    expect(new Set(read.items.map(item => item.position)).size).toBe(read.items.length);
  });
});
