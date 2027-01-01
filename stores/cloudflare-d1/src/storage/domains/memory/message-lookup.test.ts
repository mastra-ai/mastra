import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MemoryStorageD1 } from './index';

const mf = new Miniflare({ modules: true, script: 'export default {};', d1Databases: { DB: ':memory:' } });
const db = await mf.getD1Database('DB');
let reads = 0;
// Count D1's actual rows_read for each statement, including batched context windows.
function meter(statement: ReturnType<typeof db.prepare>): ReturnType<typeof db.prepare> {
  return new Proxy(statement, {
    get(target, key) {
      if (key === 'bind') return (...values: unknown[]) => meter(target.bind(...values));
      if (key === 'all')
        return async () => {
          const result = await target.all();
          reads += result.meta.rows_read;
          return result;
        };
      return Reflect.get(target, key);
    },
  });
}
const binding = new Proxy(db, {
  get(target, key) {
    if (key === 'prepare') return (sql: string) => meter(target.prepare(sql));
    return Reflect.get(target, key);
  },
});
const memory = new MemoryStorageD1({ binding, tablePrefix: 'lookup_' });
const threadId = 't';
const args = { threadId, resourceId: 'r', perPage: 0 };
const around = (id: string) => ({ id, withPreviousMessages: 1, withNextMessages: 1 });
const ids = ({ messages }: { messages: { id: string }[] }) => messages.map(m => m.id);
const createdAt = new Date('2026-01-01T00:00:00Z');
const ordered = ['C', 'a', 'b', 'd', 'e', '\uE000', '𐀀'];
beforeAll(async () => {
  await memory.init();
  await memory.saveThread({ thread: { id: threadId, resourceId: 'r', title: '', createdAt, updatedAt: createdAt } });
  await memory.saveMessages({
    messages: ['d', 'a', 'C', 'b', 'e', '𐀀', '\uE000'].map(id => ({
      id,
      threadId,
      resourceId: 'r',
      role: 'user',
      createdAt,
      content: { format: 2, parts: [{ type: 'text', text: id }] },
    })),
  });
});
afterAll(() => mf.dispose());
it('returns the requested ID, not the highest ID at that timestamp', async () => {
  expect(ids(await memory.listMessages({ threadId, perPage: 0, include: [{ id: 'a' }] }))).toEqual(['a']);
});
it('includes both immediate neighbours and respects the ends of a tied group', async () => {
  for (const [i, id] of ordered.entries())
    expect(ids(await memory.listMessages({ ...args, include: [around(id)] }))).toEqual(
      ordered.slice(Math.max(0, i - 1), i + 2),
    );
});
it.each(['ASC', 'DESC'] as const)('joins tied pages without repeats in %s byte order', async direction => {
  const options = { ...args, orderBy: { field: 'createdAt' as const, direction } };
  const pages: string[] = [];
  for (let page = 0; page < 4; page++) pages.push(...ids(await memory.listMessages({ ...options, perPage: 2, page })));
  expect(pages).toEqual(direction === 'ASC' ? ordered : [...ordered].reverse());
  expect(pages).toEqual(ids(await memory.listMessages({ ...options, perPage: false })));
});
it('merges overlapping windows, duplicates and page hits and skips missing IDs', async () => {
  expect(
    ids(
      await memory.listMessages({
        ...args,
        perPage: 1,
        include: [{ id: 'a' }, around('a'), around('b'), around('missing')],
      }),
    ),
  ).toEqual(['C', 'a', 'b', 'd']);
});
const insert = db.prepare(
  "INSERT INTO lookup_mastra_messages (id,thread_id,content,role,type,createdAt,resourceId) VALUES (?,?,?,'user','v2',?,?)",
);
function row(id: string, thread: string, resource = 'r', ms = 0) {
  return insert.bind(
    id,
    thread,
    JSON.stringify({ format: 2, parts: [{ type: 'text', text: id }] }),
    new Date(createdAt.getTime() + ms).toISOString(),
    resource,
  );
}
it('limits both targets and neighbours to the requested resource', async () => {
  await db.batch([
    row('s1', 'scope'),
    row('s2', 'scope', 'other'),
    row('s3', 'scope'),
    row('s4', 'scope', 'other'),
    row('s5', 'scope'),
  ]);
  expect(ids(await memory.listMessages({ ...args, include: [{ id: 's2' }, around('s4')] }))).toEqual([]);
  expect(ids(await memory.listMessages({ ...args, include: [around('s3')] }))).toEqual(['s1', 's3', 's5']);
});
it('supports more than 100 targets and five context terms', async () => {
  const keys = Array.from({ length: 150 }, (_, i) => `k${100 + i}`);
  await db.batch(keys.map(id => row(id, 'batch')));
  expect(ids(await memory.listMessages({ ...args, include: keys.map(id => ({ id })) }))).toEqual(keys);
  expect(ids(await memory.listMessages({ ...args, include: keys.slice(1, 7).map(around) }))).toEqual(keys.slice(0, 8));
});
it.each([false, true])('bounds reads as a tied thread grows (context: %s)', async context => {
  const thread = context ? 'context' : 'exact';
  const key = (i: number) => `${thread}${1000 + i}`;
  const include = Array.from({ length: context ? 4 : 20 }, (_, i) =>
    context ? around(key(4 * i + 1)) : { id: key(4 * i + 1) },
  );
  async function measure(start: number, length: number) {
    await db.batch(Array.from({ length }, (_, i) => row(key(i + start), thread)));
    const before = reads;
    const result = await memory.listMessages({ ...args, threadId: thread, include });
    const count = reads - before;
    expect.soft(result.messages).toHaveLength(context ? 12 : 20);
    return count;
  }
  const small = await measure(0, 100);
  const large = await measure(100, 900);
  expect(large).toBe(small);
  expect(small).toBeGreaterThan(0);
  expect(small).toBeLessThanOrEqual(context ? 80 : 100);
});
it('indexes a populated table once without changing messages', async () => {
  const index = 'lookup_mastra_messages_thread_createdat_id_idx';
  await db.prepare(`DROP INDEX IF EXISTS ${index}`).run();
  const snapshot = async () => (await db.prepare('SELECT * FROM lookup_mastra_messages ORDER BY id').all()).results;
  const before = await snapshot();
  await memory.init();
  expect(
    (await db.prepare(`PRAGMA index_info(${index})`).all()).results.map((column: { name: string }) => column.name),
  ).toEqual(['thread_id', 'createdAt', 'id']);
  const schema = async () =>
    (await db.prepare("SELECT * FROM sqlite_master WHERE tbl_name='lookup_mastra_messages' ORDER BY name").all())
      .results;
  const indexed = await schema();
  await memory.init();
  expect(await schema()).toEqual(indexed);
  expect(await snapshot()).toEqual(before);
});

it('still starts and returns the requested ID when D1 cannot build the index', async () => {
  const index = 'lookup_mastra_messages_thread_createdat_id_idx';
  await db.prepare(`DROP INDEX IF EXISTS ${index}`).run();
  await run(legacy);
  const failing = new Proxy(binding, {
    get(target, key) {
      if (key !== 'prepare') return Reflect.get(target, key);
      return (sql: string) => {
        if (sql.startsWith(`CREATE INDEX IF NOT EXISTS ${index} `)) throw new Error('D1_ERROR: query exceeded timeout');
        return target.prepare(sql);
      };
    },
  });
  const limited = new MemoryStorageD1({ binding: failing, tablePrefix: 'lookup_' });
  await limited.init();
  expect(await run(`PRAGMA index_info(${short})`)).toHaveLength(2);
  expect(await db.prepare(`PRAGMA index_info(${index})`).all()).toMatchObject({ results: [] });
  expect(ids(await limited.listMessages({ ...args, include: [around('a')] }))).toEqual(['C', 'a', 'b']);
  await memory.init();
  expect((await db.prepare(`PRAGMA index_info(${index})`).all()).results).toHaveLength(3);
});

const short = 'lookup_mastra_messages_thread_createdat_idx';
const full = 'lookup_mastra_messages_thread_createdat_id_idx';
const legacy = `CREATE INDEX IF NOT EXISTS ${short} ON lookup_mastra_messages (thread_id, createdAt)`;
const run = async (sql: string) => (await db.prepare(sql).all()).results;
it('replaces the shorter index before paging an upgraded thread', async () => {
  await run(`DROP INDEX IF EXISTS ${full}`);
  await run(legacy);
  await db.batch(Array.from({ length: 1000 }, (_, i) => row(`upgrade${1000 + i}`, 'upgrade-page', 'r', i)));
  await memory.init();
  const schema = () => run("SELECT name, sql FROM sqlite_master WHERE tbl_name='lookup_mastra_messages' ORDER BY name");
  const before = await schema();
  expect.soft(await run(`PRAGMA index_info(${short})`)).toEqual([]);
  expect(await run(`PRAGMA index_info(${full})`)).toHaveLength(3);
  await memory.init();
  expect(await schema()).toEqual(before);
  const start = reads;
  const page = await memory.listMessages({
    ...args,
    threadId: 'upgrade-page',
    perPage: 40,
    orderBy: { field: 'createdAt', direction: 'DESC' },
  });
  expect(page.messages).toHaveLength(40);
  expect(reads - start).toBeLessThan(1200);
});

it.each([true, false])('leaves custom index definitions alone (custom replacement: %s)', async replacement => {
  await run(`DROP INDEX IF EXISTS ${short}`);
  await run(`DROP INDEX IF EXISTS ${full}`);
  if (replacement) await run(legacy);
  await run(`CREATE INDEX ${replacement ? full : short} ON lookup_mastra_messages (resourceId)`);
  await memory.init();
  expect(await run(`PRAGMA index_info(${short})`)).toHaveLength(replacement ? 2 : 1);
  await run(`DROP INDEX IF EXISTS ${replacement ? full : short}`);
  await memory.init();
});

it('still starts when the shorter index cannot be removed', async () => {
  await run(legacy);
  const limited = new MemoryStorageD1({
    binding: new Proxy(binding, {
      get(target, key) {
        if (key !== 'prepare') return Reflect.get(target, key);
        return (sql: string) => {
          if (sql === `DROP INDEX IF EXISTS ${short}`) throw new Error('drop failed');
          return target.prepare(sql);
        };
      },
    }),
    tablePrefix: 'lookup_',
  });
  await limited.init();
  expect(await run(`PRAGMA index_info(${short})`)).toHaveLength(2);
  expect(await run(`PRAGMA index_info(${full})`)).toHaveLength(3);
  await memory.init();
  expect(await run(`PRAGMA index_info(${short})`)).toEqual([]);
});
