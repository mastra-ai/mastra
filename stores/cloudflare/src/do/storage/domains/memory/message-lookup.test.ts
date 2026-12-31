import { Miniflare } from 'miniflare';
import { afterAll, expect, it } from 'vitest';
import { CloudflareDOStorage } from '../../../index';

// Run the store's SQL in workerd: node:sqlite has neither rowsRead nor the five-term limit.
const mf = new Miniflare({
  modules: true,
  compatibilityDate: '2026-07-01',
  durableObjects: { DB: { className: 'DB', useSQLite: true } },
  script: `
    import { DurableObject } from 'cloudflare:workers';
    export class DB extends DurableObject {
      async fetch(request) {
        const { query, params, batch } = await request.json();
        const { storage } = this.ctx;
        if (batch) {
          storage.transactionSync(() => {
            for (const row of batch) storage.sql.exec(query, ...row).toArray();
          });
          return Response.json({rows: [], read: 0});
        }
        const cursor = storage.sql.exec(query, ...params);
        return Response.json({rows: cursor.toArray(), read: cursor.rowsRead});
      }
    }
    export default { fetch(request, { DB }) { return DB.get(DB.idFromName(new URL(request.url).pathname)).fetch(request); } };`,
});
afterAll(() => mf.dispose());

function row(id: string, ms = 0, thread = 'thread', resource = 'r') {
  return [
    id,
    thread,
    JSON.stringify({ format: 2, parts: [{ type: 'text', text: id }] }),
    'user',
    'v2',
    new Date(1700000000000 + ms).toISOString(),
    resource,
  ];
}
async function open(name: string, failIndex: boolean | 'drop' = false) {
  let reads = 0;
  async function run(query: string, params: unknown[] = [], batch?: string[][]) {
    const response = await mf.dispatchFetch(`http://store/${name}`, {
      method: 'POST',
      body: JSON.stringify({ query, params, batch }),
    });
    if (!response.ok) throw new Error(await response.text());
    const result: { rows: Record<string, unknown>[]; read: number } = JSON.parse(await response.text());
    reads += result.read;
    return result.rows;
  }
  const sql = {
    exec: (query: string, ...params: unknown[]) => {
      if (failIndex === 'drop' && query.startsWith('DROP INDEX IF EXISTS test_mastra_messages_thread_createdat_idx'))
        throw new Error('drop failed');
      if (
        failIndex === true &&
        query.startsWith('CREATE INDEX IF NOT EXISTS test_mastra_messages_thread_createdat_id_idx ')
      ) {
        throw new Error('database or disk is full: SQLITE_FULL');
      }
      return { toArray: () => run(query, params) };
    },
  };
  const store = new CloudflareDOStorage({ sql: sql as never, tablePrefix: 'test_' });
  await store.init();
  const memory = (await store.getStore('memory'))!;
  return {
    memory,
    run,
    reads: () => reads,
    seed: (batch: string[][]) =>
      run(
        'INSERT INTO test_mastra_messages (id, thread_id, content, role, type, createdAt, resourceId) VALUES (?,?,?,?,?,?,?)',
        [],
        batch,
      ),
  };
}
const args = { threadId: 'thread', resourceId: 'r', perPage: 0 };
const around = (id: string) => ({ id, withPreviousMessages: 1, withNextMessages: 1 });
const ids = ({ messages }: { messages: { id: string }[] }) => messages.map(m => m.id);

it.each([false, true])('bounds the total reads for included messages (neighbours: %s)', async neighbours => {
  const db = await open(`reads-${neighbours}`);
  const count = neighbours ? 4 : 20;
  const include = Array.from({ length: count }, (_, i) => {
    const id = `m${i * 4 + 2}`;
    return neighbours ? around(id) : { id };
  });
  async function measure() {
    const start = db.reads();
    const result = await db.memory.listMessages({ ...args, include });
    expect(result.messages).toHaveLength(neighbours ? 12 : 20);
    return db.reads() - start;
  }
  await db.seed(Array.from({ length: 100 }, (_, i) => row(`m${i}`, i)));
  const small = await measure();
  await db.seed(Array.from({ length: 900 }, (_, i) => row(`m${100 + i}`, 100 + i)));
  const large = await measure();
  await db.seed(Array.from({ length: 1000 }, (_, i) => row(`o${i}`, i, 'other')));
  expect([large, await measure()]).toEqual([small, small]);
  expect(small).toBeGreaterThan(0);
  expect(small).toBeLessThanOrEqual(count * (neighbours ? 20 : 5));
});

it('keeps reads bounded when a whole thread shares one timestamp', async () => {
  const db = await open('tied-reads');
  await db.seed(Array.from({ length: 1000 }, (_, i) => row(`m${i}`)));
  const start = db.reads();
  await db.memory.listMessages({ ...args, include: [around('m500')] });
  expect(db.reads() - start).toBeLessThanOrEqual(20);
});

it('reads the newest page from the index', async () => {
  const db = await open('page-reads');
  await db.seed(Array.from({ length: 1000 }, (_, i) => row(`m${i}`, i)));
  const start = db.reads();
  await db.memory.listMessages({ ...args, perPage: 40, orderBy: { field: 'createdAt', direction: 'DESC' } });
  // The total still counts the thread once; the page itself must not scan it again.
  expect(db.reads() - start).toBeLessThan(1200);
});

it('keeps the target and its immediate neighbours on timestamp ties', async () => {
  const { memory, seed } = await open('ties');
  await seed(['d', 'a', 'C', 'b', 'e'].map(id => row(id)));
  const sorted = ['C', 'a', 'b', 'd', 'e'];
  for (const [i, id] of sorted.entries())
    expect(ids(await memory.listMessages({ ...args, include: [around(id)] }))).toEqual(
      sorted.slice(Math.max(i - 1, 0), i + 2),
    );
});

it.each(['ASC', 'DESC'] as const)('joins tied pages in byte order: %s', async direction => {
  const { memory, seed } = await open(direction);
  await seed(['d', 'a', 'C', 'b', 'e', '𐀀', '\uE000'].map(id => row(id)));
  const expected = ['C', 'a', 'b', 'd', 'e', '\uE000', '𐀀'];
  if (direction === 'DESC') expected.reverse();
  const options = { ...args, orderBy: { field: 'createdAt' as const, direction } };
  expect(ids(await memory.listMessages({ ...options, perPage: false }))).toEqual(expected);
  const pages: string[] = [];
  for (let page = 0; page < 4; page++) pages.push(...ids(await memory.listMessages({ ...options, perPage: 2, page })));
  expect(pages).toEqual(expected);
});

it('returns no page totals for includes only', async () => {
  const { memory, seed } = await open('zero');
  await seed([row('one'), row('two')]);
  const result = await memory.listMessages({ ...args, include: [{ id: 'one' }] });
  expect(ids(result)).toEqual(['one']);
  expect(result).toMatchObject({ total: 0, hasMore: false });
});

it('scopes both targets and context and merges duplicate requests', async () => {
  const { memory, seed } = await open('scope');
  await seed([
    row('a', 1),
    row('b', 2, 'thread', 'other'),
    row('c', 3),
    row('d', 4),
    row('e', 5),
    row('f', 6, 'other'),
  ]);
  expect(ids(await memory.listMessages({ ...args, include: [{ id: 'b' }, around('b')] }))).toEqual([]);
  expect(
    ids(await memory.listMessages({ ...args, include: [{ id: 'c' }, around('c'), around('missing'), { id: 'f' }] })),
  ).toEqual(['a', 'c', 'd', 'f']);
});

it('handles 150 ids and more than five neighbour windows', async () => {
  const { memory, seed } = await open('batch');
  const all = Array.from({ length: 150 }, (_, i) => `m${i}`);
  await seed(all.map((id, i) => row(id, i)));
  expect(ids(await memory.listMessages({ ...args, include: all.map(id => ({ id })) }))).toEqual(all);
  expect(ids(await memory.listMessages({ ...args, include: all.slice(1, 7).map(around) }))).toEqual(all.slice(0, 8));
});

it('indexes an existing prefixed table once without changing messages', async () => {
  const { memory, seed, run } = await open('upgrade');
  const index = 'test_mastra_messages_thread_createdat_id_idx';
  await run(`DROP INDEX IF EXISTS ${index}`);
  await seed(Array.from({ length: 1000 }, (_, i) => row(`m${i}`, i)));
  const snapshot = () => run('SELECT * FROM test_mastra_messages ORDER BY id');
  const before = await snapshot();
  await memory.init();
  expect((await run(`PRAGMA index_info(${index})`)).map(c => c.name)).toEqual(['thread_id', 'createdAt', 'id']);
  const schema = () => run("SELECT * FROM sqlite_master WHERE tbl_name = 'test_mastra_messages' ORDER BY name");
  const indexed = await schema();
  await memory.init();
  expect(await schema()).toEqual(indexed);
  expect(await snapshot()).toEqual(before);
});

it('keeps tied messages readable when the index exceeds the storage limit and retries on restart', async () => {
  const name = 'full';
  const original = await open(name);
  await original.seed([row('C'), row('a'), row('b')]);
  const index = 'test_mastra_messages_thread_createdat_id_idx';
  await original.run(`DROP INDEX IF EXISTS ${index}`);
  await original.run(legacy);
  const limited = await open(name, true);
  expect(await original.run(`PRAGMA index_info(${short})`)).toHaveLength(2);
  expect(await limited.run(`PRAGMA index_info(${index})`)).toEqual([]);
  expect(ids(await limited.memory.listMessages({ ...args, include: [around('a')] }))).toEqual(['C', 'a', 'b']);
  const restarted = await open(name);
  expect(await restarted.run(`PRAGMA index_info(${index})`)).toHaveLength(3);
});

const short = 'test_mastra_messages_thread_createdat_idx';
const full = 'test_mastra_messages_thread_createdat_id_idx';
const legacy = `CREATE INDEX IF NOT EXISTS ${short} ON test_mastra_messages (thread_id, createdAt)`;

it('replaces the shorter index before paging an upgraded thread', async () => {
  const { run, memory, seed, reads } = await open('upgrade-pages');
  await run(`DROP INDEX IF EXISTS ${full}`);
  await run(legacy);
  await seed(Array.from({ length: 1000 }, (_, i) => row(`upgrade${1000 + i}`, i, 'upgrade-page')));
  await memory.init();
  const schema = () => run("SELECT name, sql FROM sqlite_master WHERE tbl_name='test_mastra_messages' ORDER BY name");
  const before = await schema();
  expect.soft(await run(`PRAGMA index_info(${short})`)).toEqual([]);
  expect(await run(`PRAGMA index_info(${full})`)).toHaveLength(3);
  await memory.init();
  expect(await schema()).toEqual(before);
  const start = reads();
  const page = await memory.listMessages({
    ...args,
    threadId: 'upgrade-page',
    perPage: 40,
    orderBy: { field: 'createdAt', direction: 'DESC' },
  });
  expect(page.messages).toHaveLength(40);
  expect(reads() - start).toBeLessThan(1200);
});

it.each([true, false])('leaves custom index definitions alone (custom replacement: %s)', async replacement => {
  const { run, memory } = await open(`custom-${replacement}`);
  await run(`DROP INDEX IF EXISTS ${short}`);
  await run(`DROP INDEX IF EXISTS ${full}`);
  if (replacement) await run(legacy);
  await run(`CREATE INDEX ${replacement ? full : short} ON test_mastra_messages (resourceId)`);
  await memory.init();
  expect(await run(`PRAGMA index_info(${short})`)).toHaveLength(replacement ? 2 : 1);
  await run(`DROP INDEX IF EXISTS ${replacement ? full : short}`);
  await memory.init();
});

it('still starts when the shorter index cannot be removed', async () => {
  const { run, memory } = await open('drop');
  await run(legacy);
  await open('drop', 'drop');
  expect(await run(`PRAGMA index_info(${short})`)).toHaveLength(2);
  expect(await run(`PRAGMA index_info(${full})`)).toHaveLength(3);
  await memory.init();
  expect(await run(`PRAGMA index_info(${short})`)).toEqual([]);
});
