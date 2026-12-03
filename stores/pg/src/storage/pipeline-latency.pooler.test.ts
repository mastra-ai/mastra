import { performance } from 'node:perf_hooks';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PostgresStore } from './index';

const TOXIPROXY_API = 'http://localhost:8475';
const DIRECT_URL = 'postgresql://postgres:postgres@localhost:5437/postgres';
/** Toxiproxy straight to Postgres; the proxy below listens on the container port mapped to 5440. */
const LATENT_DIRECT_URL = 'postgresql://postgres:postgres@localhost:5440/postgres';
/** pgBouncer, which reaches Postgres through the shared `pg` proxy. */
const POOLER_URL = 'postgresql://postgres:postgres@localhost:6433/postgres';

/** Latency added to every reply, in ms. Requests are not delayed, so a round trip costs about this much. */
const L = 100;

async function latencyProxy(name: string, listen: string) {
  await fetch(`${TOXIPROXY_API}/proxies/${name}`, { method: 'DELETE' }).catch(() => {});
  const proxy = await fetch(`${TOXIPROXY_API}/proxies`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, listen, upstream: 'db:5432', enabled: true }),
  });
  if (!proxy.ok) throw new Error(`toxiproxy create failed: ${proxy.status} ${await proxy.text()}`);
  const toxic = await fetch(`${TOXIPROXY_API}/proxies/${name}/toxics`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'latency', attributes: { latency: L, jitter: 0 }, stream: 'downstream' }),
  });
  if (!toxic.ok) throw new Error(`toxiproxy toxic failed: ${toxic.status} ${await toxic.text()}`);
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/**
 * How many round trips a transaction costs on a slow link: one flight of two locking reads, then a
 * commit flight of two writes. Sequentially that is six round trips (BEGIN, two reads, two writes,
 * COMMIT). Pipelined it is three (BEGIN, the reads, the writes with COMMIT), or two when the
 * transaction promises its first flight only reads and locks, so BEGIN travels with it.
 */
describe.each([
  { endpoint: 'direct', url: LATENT_DIRECT_URL },
  { endpoint: 'pgBouncer in transaction mode', url: POOLER_URL },
])('a transaction of two flights over a link with $endpoint latency', ({ url }) => {
  const table = `mastra_pipeline_latency_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const direct = new Pool({ connectionString: DIRECT_URL });

  beforeAll(async () => {
    await latencyProxy('pg', '0.0.0.0:5432');
    await latencyProxy('pg-direct', '0.0.0.0:5433');
    await direct.query(`CREATE TABLE ${table} (id int PRIMARY KEY, n int NOT NULL)`);
    await direct.query(`INSERT INTO ${table} VALUES (1, 0), (2, 0)`);
  });

  afterAll(async () => {
    await direct.query(`DROP TABLE IF EXISTS ${table}`);
    await direct.end();
  });

  async function timeTransactions(pipeline: boolean, readOnlyUntilBegin = false): Promise<number> {
    // One connection, opened before timing, so only the transaction's round trips are measured.
    const pool = new Pool({ connectionString: url, max: 1, pipeline });
    const store = new PostgresStore({ id: `pipeline-latency-${pipeline}-${readOnlyUntilBegin}`, pool });
    try {
      await pool.query('SELECT 1');
      const before = (await direct.query<{ n: number }>(`SELECT n FROM ${table} WHERE id = 1`)).rows[0]!.n;
      const durations: number[] = [];
      for (let run = 0; run < 3; run++) {
        const started = performance.now();
        await store.db.tx(
          async t => {
            const [first, second] = await t.flight!(() => [
              t.one<{ n: number }>(`SELECT n FROM ${table} WHERE id = $1 FOR UPDATE`, [1]),
              t.one<{ n: number }>(`SELECT n FROM ${table} WHERE id = $1 FOR UPDATE`, [2]),
            ]);
            await t.flight!(
              () => [
                t.none(`UPDATE ${table} SET n = $2 WHERE id = $1`, [1, first.n + 1]),
                t.none(`UPDATE ${table} SET n = $2 WHERE id = $1`, [2, second.n + 1]),
              ],
              { commit: true },
            );
          },
          { readOnlyUntilBegin },
        );
        durations.push(performance.now() - started);
      }
      const after = (await direct.query<{ n: number }>(`SELECT n FROM ${table} WHERE id = 1`)).rows[0]!.n;
      expect(after).toBe(before + 3);
      return median(durations);
    } finally {
      await pool.end();
    }
  }

  it('takes about two round trips with BEGIN sent early, three with it awaited, and six on a plain pool', async () => {
    const early = await timeTransactions(true, true);
    const awaited = await timeTransactions(true);
    const plain = await timeTransactions(false);
    const measured = `early ${early} ms, awaited ${awaited} ms, plain ${plain} ms`;
    // Compared within one run, so a loaded machine slows all three alike: two, three and six round trips.
    expect(awaited - early, measured).toBeGreaterThan(0.5 * L);
    expect(plain - awaited, measured).toBeGreaterThan(L);
    // Loose sanity limits only.
    expect(early, measured).toBeGreaterThan(1.5 * L);
    expect(plain, measured).toBeLessThan(12 * L);
  });

  it('writes nothing when a statement of a pipelined commit flight fails, and keeps the connection usable', async () => {
    const pool = new Pool({ connectionString: url, max: 1, pipeline: true });
    const store = new PostgresStore({ id: 'pipeline-latency-failure', pool });
    try {
      const rowsBefore = (await direct.query(`SELECT id, n FROM ${table} ORDER BY id`)).rows;
      const failure = await store.db
        .tx(t =>
          t.flight!(
            () => [
              t.none(`UPDATE ${table} SET n = n + 100 WHERE id = $1`, [1]),
              t.none(`INSERT INTO ${table} VALUES ($1, 0)`, [2]),
              t.none(`UPDATE ${table} SET n = n + 100 WHERE id = $1`, [2]),
            ],
            { commit: true },
          ),
        )
        .catch((error: unknown) => error);
      expect((failure as { code?: string }).code).toBe('23505');
      expect((await direct.query(`SELECT id, n FROM ${table} ORDER BY id`)).rows).toEqual(rowsBefore);
      // The same connection, given back to the pool, runs the next transaction.
      const [{ n }] = await store.db.tx(t => t.flight!(() => [t.one<{ n: number }>('SELECT 1 AS n')]));
      expect(n).toBe(1);
    } finally {
      await pool.end();
    }
  });
});
