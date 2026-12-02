import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PostgresStore } from '../../index';

const connectionString = process.env.DB_URL || 'postgresql://postgres:postgres@localhost:5434/mastra';

describe('root span indexes on an upgraded database', () => {
  const schema = `roots_${randomUUID().slice(0, 8)}`;
  const spans = `"${schema}".mastra_ai_spans`;
  const pool = new pg.Pool({ connectionString });
  const newStore = (options: { skipDefaultIndexes?: boolean } = {}) =>
    new PostgresStore({ id: `roots-${randomUUID()}`, connectionString, schemaName: schema, ...options });
  const rootIndexes = async () =>
    (
      await pool.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname LIKE '%spans_root%' ORDER BY 1`,
        [schema],
      )
    ).rows.map(r => r.indexname);

  beforeAll(async () => {
    const store = newStore();
    await store.init();
    await store.close();
    // 2,000 threads with 10 traces each, under the index set of a database from before the startedAtZ indexes.
    await pool.query(`
      INSERT INTO ${spans} ("traceId", "spanId", name, "spanType", "isEvent", "threadId", "startedAt", "startedAtZ", "createdAt")
      SELECT 't' || i, 's' || i, 'agent run', 'agent_run', false, 'thread-' || (i % 2000), ts, ts, ts
      FROM (SELECT i, timestamp '2026-01-01' + i * interval '1 second' AS ts FROM generate_series(1, 20000) i) s`);
    await pool.query(`DROP INDEX "${schema}"."${schema}_mastra_ai_spans_root_startedatz_idx"`);
    await pool.query(`DROP INDEX "${schema}"."${schema}_mastra_ai_spans_root_thread_startedatz_idx"`);
    await pool.query(
      `CREATE INDEX "${schema}_mastra_ai_spans_root_spans_idx" ON ${spans} ("startedAt" DESC) WHERE "parentSpanId" IS NULL`,
    );
    await pool.query(`ANALYZE ${spans}`);
  }, 60000);

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  });

  it('replaces the legacy index on init, keeps results, and serves the list queries from the new indexes', async () => {
    const list = async (store: PostgresStore) => {
      const obs = (await store.getStore('observability'))!;
      const thread = await obs.listTraces({ filters: { threadId: 'thread-7' }, pagination: { page: 0, perPage: 5 } });
      const all = await obs.listTraces({ pagination: { page: 0, perPage: 25 } });
      return [thread, all].map(r => ({ total: r.pagination?.total, traceIds: r.spans.map(s => s.traceId) }));
    };
    // Plan of a captured statement, with seq scans off so the plan shows which index can serve it.
    const planOf = async ({ text, values }: { text: string; values: unknown[] }) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL enable_seqscan = off');
        const { rows } = await client.query(`EXPLAIN (FORMAT JSON) ${text}`, values);
        await client.query('ROLLBACK');
        return JSON.stringify(rows[0]['QUERY PLAN']);
      } finally {
        client.release();
      }
    };

    const legacy = newStore({ skipDefaultIndexes: true });
    await legacy.init();
    const before = await list(legacy);
    await legacy.close();

    const store = newStore();
    await store.init();
    expect(await rootIndexes()).toEqual([
      `${schema}_mastra_ai_spans_root_startedatz_idx`,
      `${schema}_mastra_ai_spans_root_thread_startedatz_idx`,
    ]);

    const queries: Array<{ text: string; values: unknown[] }> = [];
    const query = pg.Pool.prototype.query;
    const spy = vi.spyOn(pg.Pool.prototype, 'query').mockImplementation(function (this: pg.Pool, ...args: any[]) {
      if (typeof args[0] === 'string' && args[0].includes('"parentSpanId" IS NULL')) {
        queries.push({ text: args[0], values: args[1] ?? [] });
      }
      return (query as any).apply(this, args);
    });
    const after = await list(store);
    spy.mockRestore();
    await store.close();

    expect(after).toEqual(before);
    expect(after[0]!.total).toBe(10);

    const threadQueries = queries.filter(q => q.text.includes('"threadId" ='));
    expect(threadQueries).toHaveLength(2);
    for (const q of threadQueries) {
      expect(await planOf(q)).toContain(`"Index Name":"${schema}_mastra_ai_spans_root_thread_startedatz_idx"`);
    }
    const allPage = queries.find(q => !q.text.includes('"threadId" =') && !/COUNT\(\*\)/i.test(q.text))!;
    const allPagePlan = await planOf(allPage);
    expect(allPagePlan).toContain(`"Index Name":"${schema}_mastra_ai_spans_root_startedatz_idx"`);
    expect(allPagePlan).not.toContain('"Node Type":"Sort"');
  });

  it('finishes an interrupted legacy index drop on the next init', async () => {
    const legacy = `${schema}_mastra_ai_spans_root_spans_idx`;
    await pool.query(
      `CREATE INDEX IF NOT EXISTS "${legacy}" ON ${spans} ("startedAt" DESC) WHERE "parentSpanId" IS NULL`,
    );
    // An open reader makes the concurrent drop wait; the timeout cancels it after it marked the index invalid.
    const reader = await pool.connect();
    const dropper = await pool.connect();
    try {
      await reader.query(`BEGIN; SELECT 1 FROM ${spans} LIMIT 1`);
      await dropper.query(`SET statement_timeout = '500ms'`);
      await expect(dropper.query(`DROP INDEX CONCURRENTLY "${schema}"."${legacy}"`)).rejects.toThrow(/timeout/);
      await reader.query('COMMIT');
    } finally {
      reader.release();
      dropper.release(true);
    }
    const { rows } = await pool.query(
      `SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = $1`,
      [legacy],
    );
    expect(rows).toEqual([{ valid: false }]);

    const store = newStore();
    await store.init();
    await store.close();
    expect(await rootIndexes()).not.toContain(legacy);
  });
});
