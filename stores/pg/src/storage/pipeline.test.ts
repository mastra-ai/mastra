import { Pool } from 'pg';
import type { PoolClient, QueryResult } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PostgresStoreConfig } from '../shared/config';
import { PgVector } from '../vector';
import {
  PinnedClientAdapter,
  PoolAdapter,
  runFlight,
  sendsFlightsTogether,
  TransactionDeadlineError,
  TransactionRolledBackError,
  trustedTransactionClient,
} from './client';
import type { DbClient, TransactionClient, TxClient } from './client';
import type { Queryable } from './db/run-fencing';
import type { ObservabilityStoragePostgresVNext } from './domains/observability/v-next';
import { connectionString, TEST_CONFIG, txClientWithoutFlight } from './test-utils';
import { PostgresStore, PostgresStoreVNext } from './index';

/** `t.savepoint`, which the transactions of `tx` have and `TxClient` does not declare. */
const savepointOf =
  (t: TxClient) =>
  <T>(name: string, callback: () => Promise<T>): Promise<T> =>
    (t as unknown as TransactionClient).savepoint(name, callback);

// Without the pipeline flag that PG_TEST_PIPELINE adds to TEST_CONFIG.
const { pipeline: _pipeline, ...host } = TEST_CONFIG as PostgresStoreConfig & {
  host: string;
  port: number;
  database: string;
  user: string;
  pipeline?: boolean;
};

const stores: PostgresStore[] = [];
afterEach(async () => {
  await Promise.all(stores.splice(0).map(store => store.close()));
});

async function checkedOutPipeline(config: PostgresStoreConfig): Promise<boolean> {
  const store = new PostgresStore({ ...config, disableInit: true });
  stores.push(store);
  const client = await store.pool.connect();
  try {
    await client.query('SELECT 1');
    return client.pipeline;
  } finally {
    client.release();
  }
}

describe('the pipeline option of PostgresStore', () => {
  // The connector configs below have no `host` (it would select the host branch), so pg reads PGHOST.
  const previousPgHost = process.env.PGHOST;
  beforeAll(() => {
    process.env.PGHOST = host.host;
  });
  afterAll(() => {
    if (previousPgHost === undefined) delete process.env.PGHOST;
    else process.env.PGHOST = previousPgHost;
  });

  it('pipelines the connections of a pool built from a connection string', async () => {
    expect(await checkedOutPipeline({ id: 'pipeline-url', connectionString, pipeline: true })).toBe(true);
    expect(await checkedOutPipeline({ id: 'plain-url', connectionString })).toBe(false);
  });

  it('pipelines the connections of a pool built from host settings', async () => {
    expect(await checkedOutPipeline({ ...host, id: 'pipeline-host', pipeline: true })).toBe(true);
    expect(await checkedOutPipeline({ ...host, id: 'plain-host' })).toBe(false);
  });

  // A password function without `host` takes the Cloud SQL connector branch, which passes the whole config to `pg`.
  it('pipelines the connections of a Cloud SQL connector config', async () => {
    const connector = {
      id: 'pipeline-connector',
      port: host.port,
      database: host.database,
      user: host.user,
      password: async () => (TEST_CONFIG as { password: string }).password,
      pipeline: true,
    } as PostgresStoreConfig;
    expect(await checkedOutPipeline(connector)).toBe(true);
  });

  const connectorOf = (extra: object) => ({
    port: host.port,
    database: host.database,
    user: host.user,
    password: async () => (TEST_CONFIG as { password: string }).password,
    ...extra,
  });

  // The observability pool is built from its own config. For connection-string and host configs the store's
  // option must not reach it through a spread; a Cloud SQL style config goes to pg as it is, as on main.
  it.each([
    { shape: 'connection string', config: { connectionString, pipeline: true }, pipelined: false },
    { shape: 'host', config: { ...host, pipeline: true }, pipelined: false },
    { shape: 'Cloud SQL connector', config: connectorOf({ pipeline: true }), pipelined: true },
  ])(
    'builds the observability pool from a $shape config that carries pipeline as on main',
    async ({ config, pipelined }) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const connect = vi.spyOn(Pool.prototype, 'connect');
      const store = new PostgresStoreVNext({
        id: 'pipeline-observability',
        connectionString,
        pipeline: true,
        observability: config as never,
      });
      try {
        // Any read reaches the observability pool; the tables need not exist.
        await (store.stores.observability as ObservabilityStoragePostgresVNext)
          .getSpan({ traceId: 'trace', spanId: 'span' })
          .catch(() => undefined);
        const observabilityPools = new Set(connect.mock.contexts as Pool[]);
        observabilityPools.delete(store.pool);
        expect(observabilityPools.size).toBe(1);
        connect.mockRestore();
        for (const pool of observabilityPools) {
          const client = await pool.connect();
          client.release();
          expect(client.pipeline).toBe(pipelined);
        }
        // The same store's own pool does take the option.
        const primary = await store.pool.connect();
        primary.release();
        expect(primary.pipeline).toBe(true);
      } finally {
        connect.mockRestore();
        vi.restoreAllMocks();
        await store.close();
      }
    },
  );

  // pg's own `pipeline` field of a Cloud SQL style config reaches pg, as on main (D6 keeps only the store option away).
  it('passes a Cloud SQL connector config with pipeline to the PgVector pool as it is', async () => {
    const vector = new PgVector({ id: 'pipeline-vector', ...connectorOf({ pipeline: true }) } as never);
    try {
      const client = await vector.pool.connect();
      client.release();
      expect(client.pipeline).toBe(true);
    } finally {
      await vector.disconnect();
    }
  });
});

// Plain BEGIN does not fail on a live session, so a fake pipelined client stands in for the server.
describe('a BEGIN sent without waiting that fails', () => {
  it('fails the statements sent behind it with its error, even when they succeeded, and destroys the connection', async () => {
    const beginError = new Error('BEGIN failed');
    const sent: string[] = [];
    let failBegin: (error: unknown) => void = () => undefined;
    let released: unknown = 'not released';
    const client = {
      pipeline: true,
      query(sql: string): Promise<QueryResult> {
        sent.push(sql);
        if (sql === 'BEGIN') return new Promise((_, reject) => (failBegin = reject));
        const answered = Promise.resolve({ rows: [{ n: 1 }], rowCount: 1, command: 'SELECT' } as QueryResult);
        // The statement is answered before BEGIN's error arrives.
        void answered.then(() => failBegin(beginError));
        return answered;
      },
      release(destroy?: boolean) {
        released = destroy;
      },
    } as unknown as PoolClient;
    const adapter = new PoolAdapter({ connect: async () => client } as unknown as Pool);

    let statementOutcome: unknown;
    const outcome = await adapter
      .tx(
        async t => {
          statementOutcome = await t.flight!(() => [t.one('SELECT 1 AS n')]).catch((error: unknown) => error);
          return 'committed';
        },
        { readOnlyUntilBegin: true },
      )
      .catch((error: unknown) => error);

    expect(statementOutcome).toBe(beginError);
    expect(outcome).toBe(beginError);
    expect(sent).toEqual(['BEGIN', 'SELECT 1 AS n']);
    expect(released).toBe(true);
  });
});

/** A statement as the checked-out client received it, and how many earlier ones were still unanswered. */
type Sent = { sql: string; unanswered: number };

/**
 * Records what each checked-out client of `pool` is asked to send. `unanswered` above 0 means the
 * statement went out before an earlier reply came back, which only a pipelined connection does.
 */
function recordSent(pool: Pool): Sent[] {
  const sent: Sent[] = [];
  const recorded = new WeakSet<PoolClient>();
  const connect = pool.connect.bind(pool) as () => Promise<PoolClient>;
  pool.connect = (async () => {
    const client = await connect();
    if (!recorded.has(client)) {
      recorded.add(client);
      const query = client.query.bind(client) as (sql: string, values?: unknown[]) => Promise<unknown>;
      let unanswered = 0;
      client.query = ((sql: string, values?: unknown[]) => {
        sent.push({ sql, unanswered });
        unanswered++;
        const answered = () => {
          unanswered--;
        };
        const result = query(sql, values);
        result.then(answered, answered);
        return result;
      }) as PoolClient['query'];
    }
    return client;
  }) as Pool['connect'];
  return sent;
}

const sqlOf = (sent: Sent[]) => sent.map(statement => statement.sql);

describe.each([
  { mode: 'pipelined', pipeline: true },
  { mode: 'plain', pipeline: false },
])('transactions on a $mode pool', ({ mode, pipeline }) => {
  const table = `mastra_pipeline_tx_${mode}`;
  const insert = `INSERT INTO ${table} (id) VALUES ($1)`;
  // A user-supplied pool: the store detects pipelining on the clients it checks out.
  const pool = new Pool({ connectionString, pipeline });
  // A backend terminated during a checked-out transaction emits `error` on its client; without a listener it crashes the worker.
  pool.on('connect', client => client.on('error', () => undefined));
  const sent = recordSent(pool);
  const store = new PostgresStore({ id: `pipeline-tx-${mode}`, pool });
  const db: DbClient = store.db;
  const admin = new Pool({ connectionString });

  const storedIds = async () =>
    (await admin.query<{ id: number }>(`SELECT id FROM ${table} ORDER BY id`)).rows.map(row => row.id);
  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      (error: unknown) => error,
    );
  const code = (error: unknown) => (error as { code?: string }).code;

  beforeAll(async () => {
    await admin.query(`DROP TABLE IF EXISTS ${table}`);
    await admin.query(`CREATE TABLE ${table} (id int PRIMARY KEY)`);
  });

  beforeEach(async () => {
    await admin.query(`DELETE FROM ${table}`);
    sent.length = 0;
  });

  afterAll(async () => {
    try {
      await admin.query(`DROP TABLE IF EXISTS ${table}`);
    } finally {
      await Promise.all([pool.end(), admin.end()]);
    }
  });

  it('commits what the callback wrote', async () => {
    await db.tx(async t => {
      await t.none(insert, [1]);
      await t.flight!(() => [t.none(insert, [2]), t.none(insert, [3])]);
    });
    expect(await storedIds()).toEqual([1, 2, 3]);
    expect(sqlOf(sent).at(-1)).toBe('COMMIT');
  });

  // Statements behind a failed BEGIN run outside any transaction, so by default nothing goes out before its reply.
  it('waits for the reply to BEGIN before sending anything else by default, also on a pipelined connection', async () => {
    await db.tx(t => t.flight!(() => [t.none(insert, [1]), t.none(insert, [2])]));
    expect(sent.map(statement => statement.unanswered)).toEqual(pipeline ? [0, 0, 1, 0] : [0, 0, 0, 0]);
    expect(await storedIds()).toEqual([1, 2]);
  });

  const reads = (t: TxClient) => t.flight!(() => [t.one('SELECT 1 AS n'), t.one('SELECT 2 AS n')]);

  it('sends BEGIN with the first flight of a transaction that only reads until BEGIN is confirmed', async () => {
    await db.tx(reads, { readOnlyUntilBegin: true });
    expect(sent.map(statement => statement.unanswered)).toEqual(pipeline ? [0, 1, 2, 0] : [0, 0, 0, 0]);
  });

  // BEGIN ISOLATION LEVEL SERIALIZABLE fails on a hot standby.
  it.each(['repeatable read', 'serializable'] as const)(
    'waits for the reply to a BEGIN that sets the isolation level %s, even in a transaction that only reads until then',
    async isolationLevel => {
      await db.tx(reads, { isolationLevel, readOnlyUntilBegin: true });
      expect(sent.map(statement => statement.unanswered)).toEqual(pipeline ? [0, 0, 1, 0] : [0, 0, 0, 0]);
    },
  );

  it('sends a BEGIN that sets read committed with the first flight of a transaction that only reads until then', async () => {
    await db.tx(reads, { isolationLevel: 'read committed', readOnlyUntilBegin: true });
    expect(sent.map(statement => statement.unanswered)).toEqual(pipeline ? [0, 1, 2, 0] : [0, 0, 0, 0]);
  });

  it('tells domain code whether a flight sends its statements together', async () => {
    expect(await db.tx(async t => sendsFlightsTogether(t))).toBe(pipeline);
    expect(await db.tx(async t => sendsFlightsTogether(trustedTransactionClient(t)))).toBe(pipeline);
    // A deadline and a pinned client run flights one statement at a time.
    expect(await db.tx(async t => sendsFlightsTogether(t), { deadlineAt: Date.now() + 10_000 })).toBe(false);
    const client = await pool.connect();
    try {
      expect(await new PinnedClientAdapter(pool, client).tx(async t => sendsFlightsTogether(t))).toBe(false);
    } finally {
      client.release();
    }
    expect(sendsFlightsTogether(txClientWithoutFlight({} as TxClient))).toBe(false);
  });

  it('refuses a commit flight while BEGIN is unconfirmed', async () => {
    const error = await failure(
      db.tx(t => t.flight!(() => [t.none(insert, [1])], { commit: true }), { readOnlyUntilBegin: true }),
    );
    if (pipeline) {
      expect((error as Error).message).toMatch(/before BEGIN is confirmed/);
      expect(await storedIds()).toEqual([]);
      expect(sqlOf(sent)).toEqual(['BEGIN', 'ROLLBACK']);
    } else {
      // Without pipelining BEGIN is always awaited, so the commit flight runs.
      expect(error).toBeUndefined();
      expect(await storedIds()).toEqual([1]);
    }
  });

  describe('a BEGIN that the server refuses', () => {
    // A live session does not refuse a plain BEGIN, so this pool rewrites it into one the server rejects.
    // Everything else, the early BEGIN included, runs through the real client and server.
    const brokenBegin = 'BEGIN ISOLATION LEVEL no_such_level';
    let beginErrorCode: string | undefined;
    // Records what reaches the client: after a failed BEGIN, tx settles before the server has run
    // whatever was sent behind it, so the table alone would be read too early to show a leaked write.
    const failingPool = () => {
      const failing = Object.assign(new Pool({ connectionString, pipeline, max: 1 }), { sent: [] as string[] });
      failing.on('connect', client => client.on('error', () => undefined));
      const connect = failing.connect.bind(failing) as () => Promise<PoolClient>;
      const wrapped = new WeakSet<PoolClient>();
      failing.connect = (async () => {
        const client = await connect();
        if (wrapped.has(client)) return client;
        wrapped.add(client);
        const query = client.query.bind(client) as (sql: string, values?: unknown[]) => Promise<unknown>;
        client.query = ((sql: string, values?: unknown[]) => {
          const text = sql === 'BEGIN' ? brokenBegin : sql;
          failing.sent.push(text);
          return query(text, values);
        }) as PoolClient['query'];
        return client;
      }) as Pool['connect'];
      return failing;
    };
    const pidOf = async (pool: Pool) => {
      const client = await pool.connect();
      try {
        return ((await client.query('SELECT pg_backend_pid() AS pid')) as QueryResult<{ pid: number }>).rows[0]!.pid;
      } finally {
        client.release();
      }
    };

    beforeAll(async () => {
      beginErrorCode = code(await failure(admin.query(brokenBegin)));
      expect(beginErrorCode).toBeTruthy();
    });

    it('sends nothing behind it by default, so a first write is not made', async () => {
      const failing = failingPool();
      try {
        const error = await failure(
          new PostgresStore({ id: `failed-begin-${mode}`, pool: failing }).db.tx(t =>
            t.flight!(() => [t.none(insert, [1]), t.none(insert, [2])]),
          ),
        );
        expect(code(error)).toBe(beginErrorCode);
        expect(failing.sent).toEqual([brokenBegin]);
        expect(await storedIds()).toEqual([]);
      } finally {
        await failing.end();
      }
    });

    const lockSeven = `SELECT id FROM ${table} WHERE id = $1 FOR UPDATE`;

    /** The callback issues a write behind its first read without awaiting the read. */
    async function writeBehindUnawaitedRead(t: TxClient): Promise<void> {
      const read = t.oneOrNone(lockSeven, [7]);
      const write = t.none(insert, [8]);
      await Promise.allSettled([read, write]);
    }

    /** The callback catches its first read's error and goes on with a write. */
    async function writeAfterCaughtRead(t: TxClient): Promise<void> {
      await t.oneOrNone(lockSeven, [7]).catch(() => undefined);
      await t.none(insert, [8]);
    }

    it.each([
      { shape: 'issued without awaiting the first read', callback: writeBehindUnawaitedRead },
      { shape: 'issued after catching the first read', callback: writeAfterCaughtRead },
    ])('never sends a write $shape once it failed', async ({ callback }) => {
      await admin.query(`INSERT INTO ${table} (id) VALUES (7)`);
      const failing = failingPool();
      try {
        const error = await failure(
          new PostgresStore({ id: `failed-begin-write-${mode}`, pool: failing }).db.tx(callback, {
            readOnlyUntilBegin: true,
          }),
        );
        expect(code(error)).toBe(beginErrorCode);
        expect(failing.sent).not.toContain(insert);
        expect(await storedIds()).toEqual([7]);
      } finally {
        await failing.end();
      }
    });

    it('lets only reads and locks run behind it when the transaction promised so, and destroys the connection', async () => {
      await admin.query(`INSERT INTO ${table} (id) VALUES (7)`);
      const failing = failingPool();
      try {
        const before = await pidOf(failing);
        const error = await failure(
          new PostgresStore({ id: `failed-begin-reads-${mode}`, pool: failing }).db.tx(
            async t => {
              await t.flight!(() => [
                t.oneOrNone(`SELECT id FROM ${table} WHERE id = $1 FOR UPDATE`, [7]),
                t.one('SELECT 1 AS n'),
              ]);
              await t.none(insert, [8]);
            },
            { readOnlyUntilBegin: true },
          ),
        );
        expect(code(error)).toBe(beginErrorCode);
        // Pipelined, the reads went out behind BEGIN; the write after them never left the client.
        expect(failing.sent.filter(sql => sql.includes('FOR UPDATE'))).toHaveLength(pipeline ? 1 : 0);
        expect(failing.sent).not.toContain(insert);
        expect(await storedIds()).toEqual([7]);
        expect(await pidOf(failing)).not.toBe(before);
      } finally {
        await failing.end();
      }
    });
  });

  it('rolls back when the callback throws', async () => {
    const error = await failure(
      db.tx(async t => {
        await t.flight!(() => [t.none(insert, [1]), t.none(insert, [2])]);
        throw new Error('callback failed');
      }),
    );
    expect((error as Error).message).toBe('callback failed');
    expect(await storedIds()).toEqual([]);
    expect(sqlOf(sent).at(-1)).toBe('ROLLBACK');
  });

  it('rolls back when a statement fails', async () => {
    const error = await failure(
      db.tx(async t => {
        await t.none(insert, [1]);
        await t.none(insert, [1]);
      }),
    );
    expect(code(error)).toBe('23505');
    expect(await storedIds()).toEqual([]);
  });

  it("throws a failed statement's error, not the aborted-transaction errors of the statements behind it", async () => {
    const error = await failure(
      db.tx(t => t.flight!(() => [t.none(insert, [1]), t.none('SELECT 1/0'), t.none(insert, [2])])),
    );
    expect(code(error)).toBe('22012');
    expect(await storedIds()).toEqual([]);
  });

  it('throws the error that is first in position order, even when it is a check after a statement', async () => {
    const fenceError = new Error('fence check failed');
    const error = await failure(
      db.tx(t =>
        t.flight!(() => {
          const read = t.one('SELECT 1 AS n');
          const failing = t.none('SELECT 1/0');
          // The check rejects only after the later statement's error settled.
          const check = (async () => {
            await read;
            await failing.catch(() => undefined);
            throw fenceError;
          })();
          return [check, failing];
        }),
      ),
    );
    expect(error).toBe(fenceError);
  });

  it('returns the results in position order, each as its statement gave it', async () => {
    const results = await db.tx(t =>
      t.flight!(() => [
        t.one<{ n: number }>('SELECT 1 AS n'),
        t.oneOrNone('SELECT 1 WHERE false'),
        t.any<{ n: number }>('SELECT generate_series(1, 3) AS n'),
      ]),
    );
    expect(results).toEqual([{ n: 1 }, null, [{ n: 1 }, { n: 2 }, { n: 3 }]]);
  });

  it('throws for a statement issued after the flight function returned', async () => {
    const error = await failure(
      db.tx(t =>
        t.flight!(() => [
          (async () => {
            await t.one('SELECT 1 AS n');
            await t.none(insert, [1]);
          })(),
        ]),
      ),
    );
    expect((error as Error).message).toMatch(/A flight is open/);
    expect(await storedIds()).toEqual([]);
  });

  it('runs a savepoint and batch() after a flight', async () => {
    await db.tx(async t => {
      await t.flight!(() => [t.none(insert, [1])]);
      await savepointOf(t)('after_flight', () => t.none(insert, [2]));
      await savepointOf(t)('failing', () => t.none(insert, [1])).catch(() => undefined);
      await t.flight!(() => [t.none(insert, [3])]);
      await t.batch([t.none(insert, [4]), t.none(insert, [5])]);
    });
    expect(await storedIds()).toEqual([1, 2, 3, 4, 5]);
  });

  it('refuses a savepoint inside a flight function', async () => {
    const error = await failure(db.tx(t => t.flight!(() => [savepointOf(t)('inside', () => t.none(insert, [1]))])));
    expect((error as Error).message).toMatch(/savepoint cannot run while a flight is open/);
    expect(await storedIds()).toEqual([]);
  });

  it('keeps the results of concurrent transactions with flights apart on a small pool', async () => {
    const small = new Pool({ connectionString, pipeline, max: 2 });
    const smallDb = new PostgresStore({ id: `pipeline-small-${mode}`, pool: small }).db;
    try {
      const results = await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          smallDb.tx(async t => {
            const [a, b] = await t.flight!(() => [
              t.one<{ n: number }>('SELECT $1::int AS n', [i]),
              t.one<{ n: number }>('SELECT $1::int * 10 AS n', [i]),
            ]);
            await t.flight!(() => [t.none(insert, [100 + a.n])], { commit: true });
            return [a.n, b.n];
          }),
        ),
      );
      expect(results).toEqual(Array.from({ length: 40 }, (_, i) => [i, i * 10]));
      expect(await storedIds()).toEqual(Array.from({ length: 40 }, (_, i) => 100 + i));
    } finally {
      await small.end();
    }
  });

  it('rejects a flight inside a flight', async () => {
    const error = await failure(
      db.tx(t => t.flight!(() => [t.none(insert, [1]), t.flight!(() => [t.none(insert, [2])])])),
    );
    expect((error as Error).message).toMatch(/another flight on the same transaction is open/);
    expect(await storedIds()).toEqual([]);
  });

  describe('a flight still open when the callback throws', () => {
    // The flight waits behind a statement still running, so tx reaches its ROLLBACK or COMMIT decision first.
    it('lets a commit flight commit and sends no ROLLBACK', async () => {
      const error = await failure(
        db.tx(async t => {
          void t.none('SELECT pg_sleep(0.2)').catch(() => undefined);
          void t.flight!(() => [t.none(insert, [4])], { commit: true }).catch(() => undefined);
          throw new Error('thrown');
        }),
      );
      expect((error as Error).message).toBe('thrown');
      expect(await storedIds()).toEqual([4]);
      expect(sqlOf(sent)).not.toContain('ROLLBACK');
    });

    it('rolls a plain flight back after it settled', async () => {
      const error = await failure(
        db.tx(async t => {
          void t.none('SELECT pg_sleep(0.2)').catch(() => undefined);
          void t.flight!(() => [t.none(insert, [4])]).catch(() => undefined);
          throw new Error('thrown');
        }),
      );
      expect((error as Error).message).toBe('thrown');
      expect(await storedIds()).toEqual([]);
      expect(sqlOf(sent).at(-1)).toBe('ROLLBACK');
    });
  });

  it('settles every member and replaces the connection when the backend dies during a flight', async () => {
    let pid = 0;
    let members: Promise<unknown>[] = [];
    const error = await failure(
      db.tx(async t => {
        pid = (await t.one<{ pid: number }>('SELECT pg_backend_pid() AS pid')).pid;
        const flight = t.flight!(
          () => (members = [t.none(insert, [1]), t.none('SELECT pg_sleep(5)'), t.none(insert, [2])]),
        );
        const deadline = Date.now() + 5_000;
        while (
          !(
            await admin.query(
              `SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND state = 'active' AND query LIKE '%pg_sleep(5)%'`,
              [pid],
            )
          ).rowCount
        ) {
          if (Date.now() > deadline) throw new Error('the sleep never started');
        }
        await admin.query('SELECT pg_terminate_backend($1)', [pid]);
        await flight;
      }),
    );
    expect(code(error)).toBe('57P01');
    const outcomes = await Promise.allSettled(members);
    expect(outcomes.map(outcome => outcome.status)).toEqual(['fulfilled', 'rejected', 'rejected']);
    expect(await storedIds()).toEqual([]);
    const next = await db.tx(t => t.one<{ pid: number }>('SELECT pg_backend_pid() AS pid'));
    expect(next.pid).not.toBe(pid);
  });

  describe('runFlight', () => {
    it("uses the transaction's own flight", async () => {
      const results = await db.tx(t => runFlight(t, () => [t.one('SELECT 1 AS n'), t.none(insert, [1])]));
      expect(results).toEqual([{ n: 1 }, null]);
      expect(sent.map(statement => statement.unanswered)).toEqual(pipeline ? [0, 0, 1, 0] : [0, 0, 0, 0]);
    });

    // A pool-level client would run each statement on its own connection, in autocommit and in no fixed order.
    it('refuses the store client outside a transaction before running anything', async () => {
      const queryable: Queryable = db;
      let called = false;
      const error = await failure(
        runFlight(queryable, () => {
          called = true;
          return [queryable.none(insert, [1])];
        }),
      );
      expect((error as Error).message).toMatch(/needs a transaction's own client/);
      expect(called).toBe(false);
      expect(await storedIds()).toEqual([]);
    });

    it('returns the results in position order on a client without flight', async () => {
      const results = await db.tx(async t => {
        const plain = txClientWithoutFlight(t);
        return runFlight(plain, () => [
          plain.one<{ n: number }>('SELECT 1 AS n'),
          plain.oneOrNone('SELECT 1 WHERE false'),
        ]);
      });
      expect(results).toEqual([{ n: 1 }, null]);
    });

    it('throws the error first in position order on a client without flight', async () => {
      const fenceError = new Error('fence check failed');
      const error = await failure(
        db.tx(async t => {
          const plain = txClientWithoutFlight(t);
          await runFlight(plain, () => {
            const read = plain.one('SELECT 1 AS n');
            const failing = plain.none('SELECT 1/0');
            // The check rejects only after the later statement's error settled.
            const check = (async () => {
              await read;
              await failing.catch(() => undefined);
              throw fenceError;
            })();
            return [check, failing];
          });
        }),
      );
      expect(error).toBe(fenceError);
    });

    it('leaves the commit to tx on a client without flight', async () => {
      await db.tx(async t => {
        const plain = txClientWithoutFlight(t);
        await runFlight(plain, () => [plain.none(insert, [1])], { commit: true });
        // Nothing was committed early, so the transaction still takes statements.
        await plain.none(insert, [2]);
      });
      expect(await storedIds()).toEqual([1, 2]);
      expect(sqlOf(sent).filter(sql => sql === 'COMMIT')).toHaveLength(1);
      expect(sqlOf(sent).slice(-2)).toEqual([insert, 'COMMIT']);
    });
  });

  describe('a commit flight', () => {
    it('commits with the flight and sends no COMMIT after it', async () => {
      const results = await db.tx(async t => {
        await t.none(insert, [1]);
        return t.flight!(() => [t.none(insert, [2]), t.one<{ n: number }>('SELECT 2 AS n')], { commit: true });
      });
      expect(results).toEqual([null, { n: 2 }]);
      expect(await storedIds()).toEqual([1, 2]);
      expect(sqlOf(sent).filter(sql => sql === 'COMMIT')).toHaveLength(1);
      expect(sqlOf(sent).at(-1)).toBe('COMMIT');
      if (pipeline) expect(sent.at(-1)!.unanswered).toBe(2);
    });

    it("throws a failed statement's error and writes nothing", async () => {
      let pid = 0;
      const error = await failure(
        db.tx(async t => {
          await t.none(insert, [1]);
          pid = (await t.one<{ pid: number }>('SELECT pg_backend_pid() AS pid')).pid;
          await t.flight!(() => [t.none(insert, [2]), t.none(insert, [1]), t.none(insert, [3])], { commit: true });
        }),
      );
      expect(code(error)).toBe('23505');
      expect(error).not.toBeInstanceOf(TransactionRolledBackError);
      expect(await storedIds()).toEqual([]);
      // The server answered the pipelined COMMIT with ROLLBACK; without pipelining COMMIT was never sent.
      expect(sqlOf(sent).slice(-1)).toEqual([pipeline ? 'COMMIT' : 'ROLLBACK']);
      expect(sqlOf(sent)).not.toContain(pipeline ? 'ROLLBACK' : 'COMMIT');
      // The same connection went back to the pool (which hands out the last one released) and works.
      const next = await db.tx(async t => {
        await t.none(insert, [4]);
        return t.one<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      });
      expect(next.pid).toBe(pid);
      expect(await storedIds()).toEqual([4]);
    });

    it('keeps the data and sends no ROLLBACK when the callback throws after it', async () => {
      const error = await failure(
        db.tx(async t => {
          await t.flight!(() => [t.none(insert, [1])], { commit: true });
          throw new Error('after commit');
        }),
      );
      expect((error as Error).message).toBe('after commit');
      expect(await storedIds()).toEqual([1]);
      expect(sqlOf(sent)).not.toContain('ROLLBACK');
    });

    it('ends the transaction: any later statement throws', async () => {
      const error = await failure(
        db.tx(async t => {
          await t.flight!(() => [t.none(insert, [1])], { commit: true });
          await t.none(insert, [2]);
        }),
      );
      expect((error as Error).message).toMatch(/commit flight ended this transaction/);
      expect(await storedIds()).toEqual([1]);
    });

    it('is refused inside a savepoint before anything is sent, and the transaction stays usable', async () => {
      let refused: unknown;
      await db.tx(async t => {
        await t.none(insert, [1]);
        refused = await failure(savepointOf(t)('sp', () => t.flight!(() => [t.none(insert, [2])], { commit: true })));
        await t.none(insert, [3]);
      });
      expect((refused as Error).message).toMatch(/cannot run inside a savepoint/);
      expect(await storedIds()).toEqual([1, 3]);
      expect(sqlOf(sent)).toContain('ROLLBACK TO SAVEPOINT sp');
      expect(sqlOf(sent).filter(sql => sql === 'COMMIT')).toHaveLength(1);
      expect(sqlOf(sent).at(-1)).toBe('COMMIT');
    });

    it('runs after savepoints that closed, whether they succeeded or threw', async () => {
      await db.tx(async t => {
        await savepointOf(t)('ok', () => t.none(insert, [1]));
        await savepointOf(t)('failing', async () => {
          await t.none(insert, [2]);
          throw new Error('savepoint callback failed');
        }).catch(() => undefined);
        await t.flight!(() => [t.none(insert, [3])], { commit: true });
      });
      expect(await storedIds()).toEqual([1, 3]);
      expect(sqlOf(sent).filter(sql => sql === 'COMMIT')).toHaveLength(1);
      expect(sqlOf(sent).at(-1)).toBe('COMMIT');
    });

    it('ends the transaction: a later flight throws', async () => {
      const error = await failure(
        db.tx(async t => {
          await t.flight!(() => [t.none(insert, [1])], { commit: true });
          await t.flight!(() => []);
        }),
      );
      expect((error as Error).message).toMatch(/takes no more flights/);
      expect(await storedIds()).toEqual([1]);
    });

    it('refuses a check wrapped around a statement, before COMMIT is sent', async () => {
      const error = await failure(
        db.tx(t => t.flight!(() => [t.none(insert, [1]), t.one('SELECT 1 AS n').then(() => null)], { commit: true })),
      );
      expect((error as Error).message).toMatch(/exactly the promises of the statements/);
      expect(await storedIds()).toEqual([]);
      expect(sqlOf(sent).filter(sql => sql === 'COMMIT')).toEqual([]);
    });

    it('refuses a value pg would serialize itself, before COMMIT is sent', async () => {
      const error = await failure(
        db.tx(t =>
          t.flight!(() => [t.none(insert, [1]), t.none(`SELECT $1::jsonb`, [{ not: 'serialized' }])], {
            commit: true,
          }),
        ),
      );
      expect((error as Error).message).toMatch(/Serialize objects before the flight/);
      expect(await storedIds()).toEqual([]);
      expect(sqlOf(sent).filter(sql => sql === 'COMMIT')).toEqual([]);
    });

    it('never commits a transaction that kept an earlier failure, even when the caller catches both', async () => {
      const error = await failure(
        db.tx(async t => {
          await t.none(insert, [1]);
          // A row-count failure: the server's transaction is still healthy, so only the kept error stops a commit.
          await t.one('SELECT 1 WHERE false').catch(() => undefined);
          await t.flight!(() => [t.none(insert, [2])], { commit: true }).catch(() => undefined);
        }),
      );
      expect((error as Error).message).toMatch(/No data returned/);
      expect(await storedIds()).toEqual([]);
      expect(sqlOf(sent)).not.toContain('COMMIT');
      expect(sqlOf(sent).at(-1)).toBe('ROLLBACK');
    });

    it('refuses values that are not an array, before COMMIT is sent', async () => {
      const error = await failure(
        db.tx(t => t.flight!(() => [t.none(insert, [1]), t.none(insert, '2' as never)], { commit: true })),
      );
      expect((error as Error).message).toMatch(/Serialize objects before the flight/);
      expect(await storedIds()).toEqual([]);
      expect(sqlOf(sent).filter(sql => sql === 'COMMIT')).toEqual([]);
    });

    it('refuses a sparse member array before COMMIT is sent', async () => {
      const error = await failure(
        db.tx(t =>
          t.flight!(
            () => {
              void t.none(insert, [1]);
              return new Array<Promise<null>>(1) as [Promise<null>];
            },
            { commit: true },
          ),
        ),
      );
      expect((error as Error).message).toMatch(/exactly the promises of the statements/);
      expect(await storedIds()).toEqual([]);
      expect(sqlOf(sent).filter(sql => sql === 'COMMIT')).toEqual([]);
    });

    it('takes a plain Date and refuses one whose encoding pg could not trust', async () => {
      class ThrowingDate extends Date {
        override getTime(): number {
          throw new Error('getTime failed');
        }
      }
      await db.tx(t =>
        t.flight!(() => [t.none(insert, [1]), t.none('SELECT $1::timestamptz', [new Date()])], { commit: true }),
      );
      expect(await storedIds()).toEqual([1]);
      const error = await failure(
        db.tx(t =>
          t.flight!(() => [t.none(insert, [2]), t.none('SELECT $1::timestamptz', [new ThrowingDate()])], {
            commit: true,
          }),
        ),
      );
      expect((error as Error).message).toMatch(/Serialize objects before the flight/);
      expect(await storedIds()).toEqual([1]);
    });

    it('takes an empty byte view, the way pg encodes it', async () => {
      await db.tx(t =>
        t.flight!(() => [t.none(insert, [1]), t.none('SELECT $1::bytea', [new Uint8Array(0)])], { commit: true }),
      );
      expect(await storedIds()).toEqual([1]);
    });

    // pg would fail to encode these after the statements before them and COMMIT were on their way.
    it.each([
      { value: 'a proxied Date', make: () => new Proxy(new Date(), {}) },
      {
        value: 'a DataView whose buffer was transferred',
        make: () => {
          const buffer = new ArrayBuffer(8);
          const view = new DataView(buffer);
          structuredClone(buffer, { transfer: [buffer] });
          return view;
        },
      },
    ])('refuses $value before COMMIT is sent', async ({ make }) => {
      const error = await failure(
        db.tx(t => t.flight!(() => [t.none(insert, [1]), t.none('SELECT $1', [make()])], { commit: true })),
      );
      expect((error as Error).message).toMatch(/^A commit flight/);
      expect(await storedIds()).toEqual([]);
      expect(sqlOf(sent)).not.toContain('COMMIT');
    });

    // The caller catches the refusal and returns: the statements the flight already issued must not commit.
    it.each([
      {
        refusal: 'a value pg would serialize itself',
        message: /Serialize objects before the flight/,
        run: (t: TxClient) =>
          t.flight!(() => [t.none(insert, [1]), t.none(`SELECT $1::jsonb`, [{ not: 'serialized' }])], {
            commit: true,
          }),
      },
      {
        refusal: 'a check wrapped around a statement',
        message: /exactly the promises of the statements/,
        run: (t: TxClient) =>
          t.flight!(() => [t.none(insert, [1]), t.one('SELECT 1 AS n').then(() => null)], { commit: true }),
      },
      {
        refusal: 'a savepoint inside the flight',
        message: /savepoint cannot run while a flight is open/,
        run: (t: TxClient) =>
          t.flight!(() => [t.none(insert, [1]), savepointOf(t)('inside', () => t.none(insert, [2]))]),
      },
      {
        refusal: 'a nested flight',
        message: /another flight on the same transaction is open/,
        run: (t: TxClient) => t.flight!(() => [t.flight!(() => []), t.none(insert, [1])]),
      },
      {
        refusal: 'a statement issued after the flight function returned',
        message: /A flight is open/,
        run: (t: TxClient) =>
          t.flight!(() => [
            t.none(insert, [1]),
            (async () => {
              await t.one('SELECT 1 AS n');
              await t.none(insert, [2]);
            })(),
          ]),
      },
      {
        refusal: 'a flight function that throws after issuing a statement',
        message: /flight function failed/,
        run: (t: TxClient) =>
          t.flight!(() => {
            void t.none(insert, [1]);
            throw new Error('flight function failed');
          }),
      },
    ])('rolls back when the caller catches a refusal of $refusal', async ({ message, run }) => {
      const error = await failure(
        db.tx(async t => {
          await run(t).catch(() => undefined);
          return 'returned normally';
        }),
      );
      expect((error as Error).message).toMatch(message);
      expect(await storedIds()).toEqual([]);
      expect(sqlOf(sent)).not.toContain('COMMIT');
      expect(sqlOf(sent).at(-1)).toBe('ROLLBACK');
    });

    it('sends no COMMIT when fn catches a refusal of its own and returns only its valid statement', async () => {
      const error = await failure(
        db.tx(t =>
          t.flight!(
            () => {
              const first = t.none(insert, [1]);
              try {
                void t.none(`SELECT $1::jsonb`, [{ not: 'serialized' }]);
              } catch {
                // fn swallows the refusal; the transaction must still not commit.
              }
              return [first];
            },
            { commit: true },
          ),
        ),
      );
      expect((error as Error).message).toMatch(/Serialize objects before the flight/);
      expect(await storedIds()).toEqual([]);
      expect(sqlOf(sent)).not.toContain('COMMIT');
      expect(sqlOf(sent).at(-1)).toBe('ROLLBACK');
    });

    it('rolls back when the check of a value itself throws and both fn and the callback catch it', async () => {
      // Checking a cyclic array recurses until the stack overflows.
      const cyclic: unknown[] = [];
      cyclic.push(cyclic);
      const error = await failure(
        db.tx(async t => {
          await t.flight!(
            () => {
              const write = t.none(insert, [1]);
              try {
                void t.none('SELECT $1', [cyclic]);
              } catch {
                // fn swallows the failed check.
              }
              return [write];
            },
            { commit: true },
          ).catch(() => undefined);
        }),
      );
      expect((error as Error).message).toMatch(/^A commit flight/);
      expect(await storedIds()).toEqual([]);
      expect(sqlOf(sent)).not.toContain('COMMIT');
    });

    it('leaves no unhandled rejection when it refuses a member that rejects later', async () => {
      const unhandled: unknown[] = [];
      const listener = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', listener);
      try {
        const error = await failure(
          db.tx(t =>
            t.flight!(() => [t.none(insert, [1]), t.one('SELECT 1 WHERE false').then(() => null)], { commit: true }),
          ),
        );
        // The flight got as far as the member check, so the wrapped member exists and rejects.
        expect((error as Error).message).toBe(
          'A commit flight must return exactly the promises of the statements it issues, one per statement, with nothing wrapped around them.',
        );
        // Node reports an unhandled rejection after the microtasks that follow it ran.
        await new Promise(resolve => setImmediate(resolve));
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', listener);
      }
    });

    it('reports a failure the caller swallowed before it instead of committing', async () => {
      const error = await failure(
        db.tx(async t => {
          await t.none(insert, [1]);
          await t.none('SELECT 1/0').catch(() => undefined);
          await t.flight!(() => [t.none(insert, [2])], { commit: true });
        }),
      );
      expect(code(error)).toBe('22012');
      expect(await storedIds()).toEqual([]);
    });
  });

  describe('a transaction with a deadline', () => {
    it('runs its statements one at a time and commits', async () => {
      await db.tx(t => t.flight!(() => [t.none(insert, [1]), t.none(insert, [2])], { commit: true }), {
        deadlineAt: Date.now() + 10_000,
      });
      expect(await storedIds()).toEqual([1, 2]);
      expect(sent.every(statement => statement.unanswered === 0)).toBe(true);
    });

    it('still stops a statement at the deadline', async () => {
      // Long enough for the sleep to start, so the server's statement_timeout is what stops it.
      const error = await failure(
        db.tx(t => t.flight!(() => [t.none(insert, [1]), t.none('SELECT pg_sleep(10)')]), {
          deadlineAt: Date.now() + 2_000,
        }),
      );
      expect(error).toBeInstanceOf(TransactionDeadlineError);
      expect(sqlOf(sent)).toContain('SELECT pg_sleep(10)');
      expect(code((error as Error).cause)).toBe('57014');
      expect(await storedIds()).toEqual([]);
    });
  });

  it('runs flights one statement at a time on a pinned client', async () => {
    const client = await pool.connect();
    try {
      const pinned = new PinnedClientAdapter(pool, client);
      const run = (fn: (t: TxClient) => Promise<unknown>) => pinned.tx(fn);
      await run(t => t.flight!(() => [t.none(insert, [1]), t.none(insert, [2])], { commit: true }));
      const error = await failure(
        run(t => t.flight!(() => [t.none(insert, [3]), t.none(insert, [1])], { commit: true })),
      );
      expect(code(error)).toBe('23505');
      expect(await storedIds()).toEqual([1, 2]);
      expect(sent.every(statement => statement.unanswered === 0)).toBe(true);
      expect(sqlOf(sent).slice(-3)).toEqual([insert, insert, 'ROLLBACK']);
    } finally {
      client.release();
    }
  });
});
