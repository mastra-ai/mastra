import { types } from 'node:util';
import pg from 'pg';
import type { Pool, PoolClient, QueryResult } from 'pg';
import type { SchemaSnapshot, SchemaSnapshotHost } from './db/schema-snapshot';

// Re-export pg types for consumers
export type { Pool, PoolClient, QueryResult } from 'pg';

/**
 * Values array for parameterized queries.
 */
export type QueryValues = unknown[];

/**
 * Common interface for database clients.
 * PoolAdapter implements this interface by wrapping a pg.Pool.
 */
export interface DbClient {
  /**
   * The underlying connection pool.
   */
  readonly $pool: Pool;

  /**
   * Acquire a client from the pool for manual query execution.
   * Remember to call client.release() when done.
   */
  connect(): Promise<PoolClient>;

  /**
   * Execute a query that returns no data.
   * Use for INSERT, UPDATE, DELETE without RETURNING.
   */
  none(query: string, values?: QueryValues): Promise<null>;

  /**
   * Execute a query that returns exactly one row.
   * @throws Error if zero or more than one row is returned
   */
  one<T = any>(query: string, values?: QueryValues): Promise<T>;

  /**
   * Execute a query that returns zero or one row.
   * @returns The row, or null if no rows returned
   * @throws Error if more than one row is returned
   */
  oneOrNone<T = any>(query: string, values?: QueryValues): Promise<T | null>;

  /**
   * Execute a query that returns any number of rows (including zero).
   * Alias for manyOrNone.
   */
  any<T = any>(query: string, values?: QueryValues): Promise<T[]>;

  /**
   * Execute a query that returns zero or more rows.
   */
  manyOrNone<T = any>(query: string, values?: QueryValues): Promise<T[]>;

  /**
   * Execute a query that returns at least one row.
   * @throws Error if no rows are returned
   */
  many<T = any>(query: string, values?: QueryValues): Promise<T[]>;

  /**
   * Execute a raw query, returning the full result object.
   */
  query(query: string, values?: QueryValues): Promise<QueryResult>;

  /**
   * Execute a function within a transaction.
   * Automatically handles BEGIN, COMMIT, and ROLLBACK.
   */
  tx<T>(callback: (t: TxClient) => Promise<T>, options?: TxOptions): Promise<T>;

  /**
   * Run a statement that can't be in a transaction (`CREATE INDEX CONCURRENTLY`),
   * giving up with SQLSTATE 55P03 when it waits on one lock longer than `lockTimeoutMs`.
   * Behind a transaction pooler the statement runs without the limit.
   */
  noneWithLockTimeout?(query: string, lockTimeoutMs: number): Promise<null>;
}

/** @experimental */
export interface TxOptions {
  /**
   * Absolute time (epoch ms) by which the transaction's work must be done. It is checked before
   * BEGIN (after waiting for a pool connection, or for the pinned client's queue), before each
   * statement and again after setting that statement's timeouts, and before COMMIT. Each statement
   * runs with `statement_timeout` and `lock_timeout` set to the time left, so the server ends it
   * there. Not bounded: BEGIN, the `SET LOCAL` round trips, ROLLBACK, and COMMIT once sent. A
   * deadline therefore stops new work in time but can be overrun by those round trips; an expired
   * `pool.connect()` is abandoned and its late connection released.
   */
  deadlineAt?: number;
  /**
   * Isolation level the transaction starts with, sent in its `BEGIN`. Defaults to the session's
   * level.
   */
  isolationLevel?: 'read committed' | 'repeatable read' | 'serializable';
  /**
   * The caller's promise that every statement this transaction sends before `BEGIN`'s reply is
   * checked only reads or takes locks, and writes nothing. In practice that is the transaction's
   * first statements: the first flight, or the first statement outside a flight.
   *
   * Only then, on a pipelined connection, without `deadlineAt` and with the isolation level unset or
   * `'read committed'`, does `BEGIN` go out together with those statements instead of first. If
   * `BEGIN` fails, the statements behind it run outside any transaction, so they must have no lasting
   * effect; reads and locks have none. No result reaches the callback before `BEGIN`'s reply was
   * checked, `tx` throws `BEGIN`'s error and destroys the connection. A commit flight started while
   * `BEGIN` is unconfirmed throws. Everything else the promise covers is the caller's to keep: the
   * client cannot tell a read from a write. Without this option `tx` waits for `BEGIN`'s reply
   * before it sends anything else, as it always did.
   *
   * @internal For this package's own transactions.
   * @experimental
   */
  readOnlyUntilBegin?: boolean;
}

const ISOLATION_LEVELS = {
  'read committed': 'READ COMMITTED',
  'repeatable read': 'REPEATABLE READ',
  serializable: 'SERIALIZABLE',
} as const;

function beginStatement(options?: TxOptions): string {
  return options?.isolationLevel ? `BEGIN ISOLATION LEVEL ${ISOLATION_LEVELS[options.isolationLevel]}` : 'BEGIN';
}

/**
 * Whether `tx` may send the statements behind `BEGIN` before its reply came back. Statements behind
 * a failed `BEGIN` run and commit one by one, so the transaction must promise they write nothing
 * ({@link TxOptions.readOnlyUntilBegin}), and `BEGIN` must be one that does not fail on a live session
 * for its own reasons: `BEGIN ISOLATION LEVEL SERIALIZABLE` fails on a hot standby. A deadline keeps
 * every round trip of its transaction sequential.
 */
function beginsEarly(client: PoolClient, options?: TxOptions): boolean {
  return (
    options?.readOnlyUntilBegin === true &&
    isPipelined(client) &&
    options?.deadlineAt === undefined &&
    (options?.isolationLevel === undefined || options.isolationLevel === 'read committed')
  );
}

/** @experimental */
export interface TransactionTimeoutOptions {
  /**
   * How long, in ms, a deadline-bound transaction may reuse the `statement_timeout` and
   * `lock_timeout` it set instead of setting them again before the next statement. When more than
   * twice this is left, the timeouts are set to the time left minus this, so a reused setting
   * never gives a statement more time than is left; a statement may be stopped up to this much
   * earlier than with `0`. A setting is reused only within this long of reading the clock for it,
   * never after a refresh that took this long or failed, and never after `ROLLBACK TO SAVEPOINT`
   * (which restores the earlier setting). Only this package's own SQL reuses a setting: any
   * statement sent through the `TxClient` a caller gets (from `tx()` or
   * `pgKnowledgeTransactionClient`) may change the timeouts, in a function or `DO` block for
   * example, so the next statement sets them again. `0` (the default) sets them before every statement.
   */
  timeoutHeadroomMs?: number;
}

/** The transaction ran past its `deadlineAt` and was rolled back. Nothing in it was applied. */
export class TransactionDeadlineError extends Error {
  readonly retryable = true;
  constructor(options?: { cause?: unknown }) {
    super('The transaction ran past its deadline and was rolled back.', options);
    this.name = 'TransactionDeadlineError';
  }
}

/** `query_canceled` (statement_timeout) and `lock_not_available` (lock_timeout). */
const DEADLINE_SQLSTATES = new Set(['57014', '55P03']);

/**
 * Store SQL that may restore or change `statement_timeout`/`lock_timeout`. Matched anywhere in the
 * text, so comments and multi-statement strings can't hide it; a false match only costs one more refresh.
 */
const MAY_CHANGE_TIMEOUTS = /rollback|\breset\b|set_config|\bset\b[\s\S]*\b(statement_timeout|lock_timeout)\b/i;

const trustedViews = new WeakMap<TransactionClient, TxClient>();

/**
 * The same transaction as `tx`, for this package's own SQL: its statements may reuse the timeouts
 * set within the headroom, where the caller's `tx` sets them again after each of its statements.
 * Not exported from the package. Returns `tx` itself when it is not a {@link TransactionClient}.
 */
export function trustedTransactionClient(tx: TxClient): TxClient {
  return (tx instanceof TransactionClient && trustedViews.get(tx)) || tx;
}

/**
 * Whether `client` writes queries to the socket without waiting for earlier replies (`pg`'s
 * `pipeline` option). The only place this package decides it, per checked-out client, so a pool the
 * user created with `pipeline: true` behaves like one the store created with the option.
 */
export function isPipelined(client: PoolClient): boolean {
  return client.pipeline === true;
}

function remainingMs(deadlineAt: number): number {
  return Math.ceil(deadlineAt - Date.now());
}

/** Waits for a pooled connection no longer than the deadline; a late one goes back to the pool. */
async function connectBy(pool: Pool, deadlineAt: number | undefined): Promise<PoolClient> {
  if (deadlineAt === undefined) return pool.connect();
  const left = remainingMs(deadlineAt);
  if (left <= 0) throw new TransactionDeadlineError();
  const connecting = pool.connect();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TransactionDeadlineError()), left);
  });
  try {
    return await Promise.race([connecting, late]);
  } catch (error) {
    if (error instanceof TransactionDeadlineError)
      void connecting.then(
        client => client.release(),
        () => {},
      );
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Transaction client interface for executing queries within a transaction.
 */
export interface TxClient {
  /** Application statements dispatched, including failures but excluding internal transaction control and timeout settings. */
  readonly statementCount?: number;
  none(query: string, values?: QueryValues): Promise<null>;
  one<T = any>(query: string, values?: QueryValues): Promise<T>;
  oneOrNone<T = any>(query: string, values?: QueryValues): Promise<T | null>;
  any<T = any>(query: string, values?: QueryValues): Promise<T[]>;
  manyOrNone<T = any>(query: string, values?: QueryValues): Promise<T[]>;
  many<T = any>(query: string, values?: QueryValues): Promise<T[]>;
  query(query: string, values?: QueryValues): Promise<QueryResult>;
  /**
   * Await multiple query promises. Prefer collecting results from
   * TransactionClient methods (which serialize onto one PoolClient);
   * do not start raw `client.query` calls concurrently.
   */
  batch<T>(promises: Promise<T>[]): Promise<T[]>;
  /**
   * Runs `fn` and lets the statements it issues synchronously, through this client's query methods,
   * travel to the server together when the connection is pipelined (`pg`'s `pipeline` option). The
   * server still runs them one after another, in the order they were issued.
   *
   * `fn` returns the flight's members: promises of those statements, or of an async function that
   * issues its statement before its first `await` and then checks the result. Results come back in
   * position order, each typed as its member. When members reject, the flight waits for all of them
   * to settle and throws the rejection that is first in position order; when `fn` returns its
   * statements in the order it issued them, the `25P02` errors of those behind a failed one never
   * replace its error.
   *
   * A statement issued after `fn` returned, while the flight is still open, throws, and so do a
   * nested flight and a savepoint inside a flight. Such a refusal while the flight is open, or a
   * throw from `fn` after it issued a statement, also makes the transaction roll back, even when the
   * caller (or `fn` itself) catches it.
   *
   * Without pipelining, and in a transaction with a `deadlineAt`, the statements run one after
   * another, and once one fails the statements behind it are not sent: they fail with its error, as
   * when each statement is awaited in turn. On a pipelined connection they are already on their way
   * and fail on the server with `25P02`. The transaction's `COMMIT` or `ROLLBACK` waits for the
   * flight, so a member that never settles holds the transaction open.
   *
   * With `commit: true` the flight sends `COMMIT` behind its statements and ends the transaction;
   * see {@link FlightOptions.commit}.
   *
   * Optional, so a `TxClient` written by hand without it still fits. The transactions that this
   * package's `tx()` passes to its callback always have it. Code that receives a `TxClient` from
   * elsewhere checks for `flight` and, when it is missing, issues and awaits the statements itself,
   * in whatever order that client runs them.
   *
   * @example
   * ```ts
   * const [run, guard] = await t.flight(() => [t.oneOrNone<A>(sqlA, a), t.one<B>(sqlB, b)] as const);
   * ```
   */
  flight?<const T extends readonly Promise<unknown>[]>(fn: () => T, options?: FlightOptions): Promise<FlightResults<T>>;
}

/**
 * Runs a flight on `t`: `t.flight(fn, options)` when the client has it, so a pipelined connection
 * sends the statements together. On a `TxClient` without `flight` (one written by hand), it calls
 * `fn`, waits for every member to settle, throws the rejection that is first in position order and
 * returns the results in position order. Such a client never pipelines and never commits early:
 * with `commit: true` it sends nothing extra, and the surrounding `tx` commits as it always does.
 *
 * `t` must be a transaction's client. The parameter has the shape of `Queryable`
 * (`db/run-fencing.ts`) so the domains' helpers can pass theirs, but a pool-level or pinned client
 * (one with `tx`) throws: there each statement would run on its own, in autocommit and in no fixed
 * order, and `commit: true` would mean nothing.
 */
export async function runFlight<const T extends readonly Promise<unknown>[]>(
  t: Omit<TxClient, 'batch'>,
  fn: () => T,
  options?: FlightOptions,
): Promise<FlightResults<T>> {
  if (typeof (t as Partial<DbClient>).tx === 'function') {
    throw new Error("runFlight needs a transaction's own client, not a client that opens transactions (one with tx).");
  }
  if (t.flight) return t.flight(fn, options);
  return settleInPositionOrder(fn());
}

/** Transaction clients whose flights send their statements together; see {@link sendsFlightsTogether}. */
const directFlights = new WeakSet<object>();

/**
 * Whether a flight on `t` sends its statements to the server together: `t` is a transaction's
 * client on a pipelined connection, with no `deadlineAt`, and not a pinned client's. Anywhere else a
 * flight runs its statements one after another, so a statement sent only in case it is needed costs
 * a round trip of its own; domain code checks this before sending one. Internal to the package.
 */
export function sendsFlightsTogether(t: Omit<TxClient, 'batch'>): boolean {
  return directFlights.has(t);
}

/**
 * Waits for every member to settle, then throws the rejection that is first in position order or
 * returns the results in position order.
 */
async function settleInPositionOrder<T extends readonly Promise<unknown>[]>(members: T): Promise<FlightResults<T>> {
  const outcomes = await Promise.allSettled(members);
  const failed = outcomes.find(outcome => outcome.status === 'rejected');
  if (failed) throw failed.reason;
  return outcomes.map(outcome => (outcome as PromiseFulfilledResult<unknown>).value) as FlightResults<T>;
}

/** What {@link TxClient.flight} resolves to: each member's result, in position order. */
export type FlightResults<T extends readonly unknown[]> = { -readonly [K in keyof T]: Awaited<T[K]> };

/** @experimental */
export interface FlightOptions {
  /**
   * Sends `COMMIT` with the flight. On a pipelined connection it goes to the server with the
   * statements, before any reply, so the transaction ends without another round trip.
   *
   * When a statement of the flight fails with an error the server reports (one with a SQLSTATE
   * `code`), the server answers `COMMIT` with `ROLLBACK`, nothing is written, and the flight throws
   * that statement's error. A connection error or a `query_timeout` during a pipelined commit flight
   * leaves the outcome unknown: the statements and `COMMIT` may already be with the server, which may
   * commit them, and the flight throws the connection error. A lost reply to `COMMIT` is just as
   * unknown without flights; here the window also covers the flight's statements.
   *
   * When the flight succeeded, `tx` sends no `COMMIT` of its own, and a later throw from the
   * callback leaves the transaction committed. Any statement or flight on the transaction after a
   * commit flight throws. Without pipelining, `COMMIT` follows the statements once they all
   * succeeded, and is not sent otherwise.
   *
   * Not inside a savepoint: `COMMIT` ends the whole transaction, not the savepoint, so a commit flight
   * started while a savepoint is open throws before it sends anything.
   *
   * Because `COMMIT` is already on its way, only a failure the server sees can stop it:
   * - `fn` must return exactly the promises its statements return, one per statement, with no
   *   check wrapped around them. Enforced.
   * - Values must be serialized before the flight (no objects for `pg` to `JSON.stringify` or
   *   `toPostgres`), so `pg` cannot fail to encode one after the others were sent. Enforced.
   * - The row-count checks of `one`, `oneOrNone` and `many` run after the server ran the statement.
   *   When one rejects on a pipelined connection, the flight throws but the transaction is
   *   committed; without pipelining the rejection stops `COMMIT` and the transaction rolls back, so
   *   tests on a plain pool do not catch this. Use them only where that rejection cannot happen;
   *   when a check in the client must decide whether any write of the transaction commits, run it
   *   in a flight without `commit`.
   */
  commit?: boolean;
}

/**
 * Truncate a query string for error messages.
 */
function truncateQuery(query: string, maxLength = 100): string {
  const normalized = query.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return normalized.slice(0, maxLength) + '...';
}

/**
 * Runs `query` with a session `lock_timeout`, then restores the previous value.
 * `SET LOCAL` needs a transaction, which `CREATE INDEX CONCURRENTLY` rejects.
 * A transaction pooler may run each statement on a different backend, so a session
 * setting would leak to other clients; poolers report a made-up backend pid, and
 * then the query runs without the limit.
 */
async function queryWithLockTimeout(
  client: PoolClient,
  query: string,
  lockTimeoutMs: number,
  onRestoreError: (error: unknown) => void,
): Promise<void> {
  const { rows } = await client.query<{ pid: number; lock_timeout: number }>(
    `SELECT pg_backend_pid() AS pid, setting::int AS lock_timeout FROM pg_settings WHERE name = 'lock_timeout'`,
  );
  const session = rows[0];
  const isDirect = session !== undefined && (client as PoolClient & { processID?: number }).processID === session.pid;
  // A stricter limit set by the caller stays in force.
  if (!isDirect || (session.lock_timeout > 0 && session.lock_timeout <= lockTimeoutMs)) {
    await client.query(query);
    return;
  }
  try {
    // Inside the try: a client-side timeout can reject this after the server applied it.
    await client.query(`SET lock_timeout = ${lockTimeoutMs}`);
    await client.query(query);
  } finally {
    await client.query(`SET lock_timeout = ${session.lock_timeout}`).catch(onRestoreError);
  }
}

/**
 * Adapter that wraps a pg.Pool to implement DbClient.
 */
export class PoolAdapter implements DbClient {
  constructor(
    public readonly $pool: Pool,
    private readonly onRollbackError?: (error: unknown) => void | Promise<void>,
    private readonly timeouts?: TransactionTimeoutOptions,
  ) {}

  connect(): Promise<PoolClient> {
    return this.$pool.connect();
  }

  async none(query: string, values?: QueryValues): Promise<null> {
    await this.$pool.query(query, values);
    return null;
  }

  async one<T = any>(query: string, values?: QueryValues): Promise<T> {
    const result = await this.$pool.query(query, values);
    if (result.rows.length === 0) {
      throw new Error(`No data returned from query: ${truncateQuery(query)}`);
    }
    if (result.rows.length > 1) {
      throw new Error(`Multiple rows returned when one was expected: ${truncateQuery(query)}`);
    }
    return result.rows[0] as T;
  }

  async oneOrNone<T = any>(query: string, values?: QueryValues): Promise<T | null> {
    const result = await this.$pool.query(query, values);
    if (result.rows.length === 0) {
      return null;
    }
    if (result.rows.length > 1) {
      throw new Error(`Multiple rows returned when one or none was expected: ${truncateQuery(query)}`);
    }
    return result.rows[0] as T;
  }

  async any<T = any>(query: string, values?: QueryValues): Promise<T[]> {
    const result = await this.$pool.query(query, values);
    return result.rows as T[];
  }

  async manyOrNone<T = any>(query: string, values?: QueryValues): Promise<T[]> {
    return this.any<T>(query, values);
  }

  async many<T = any>(query: string, values?: QueryValues): Promise<T[]> {
    const result = await this.$pool.query(query, values);
    if (result.rows.length === 0) {
      throw new Error(`No data returned from query: ${truncateQuery(query)}`);
    }
    return result.rows as T[];
  }

  async query(query: string, values?: QueryValues): Promise<QueryResult> {
    return this.$pool.query(query, values);
  }

  async tx<T>(callback: (t: TxClient) => Promise<T>, options?: TxOptions): Promise<T> {
    const deadlineAt = options?.deadlineAt;
    const client = await connectBy(this.$pool, deadlineAt);
    let destroyClient = false;
    try {
      let begin: Promise<unknown> | undefined;
      if (beginsEarly(client, options)) {
        begin = client.query(beginStatement(options));
        begin.catch(() => undefined);
      } else {
        try {
          await client.query(beginStatement(options));
        } catch (error) {
          destroyClient = true;
          throw error;
        }
      }
      const txClient = new TransactionClient(client, deadlineAt, this.timeouts?.timeoutHeadroomMs, { begin });
      try {
        const result = await callback(txClient);
        // Drain before COMMIT so fire-and-forget / batch tails can't race it.
        await txClient.drain();
        await begin;
        await commit(client, txClient);
        return result;
      } catch (error) {
        // Drain before ROLLBACK: Promise.all in batch() rejects on the first
        // failure while later enqueued queries may still be running. Preserve
        // the callback/drain error that caused this catch.
        await txClient.drain().catch(() => undefined);
        const beginFailure = await begin?.then(
          () => undefined,
          (beginError: unknown) => ({ beginError }),
        );
        if (beginFailure) {
          // No transaction was open, so there is nothing to roll back.
          destroyClient = true;
          throw beginFailure.beginError;
        }
        if (await endedByFlight(txClient)) throw error;
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          destroyClient = true;
          try {
            if (this.onRollbackError) await this.onRollbackError(rollbackError);
            else console.error('Failed to rollback transaction:', rollbackError);
          } catch {
            // A diagnostic callback must not replace the transaction failure.
          }
        }
        throw error;
      }
    } finally {
      client.release(destroyClient || undefined);
    }
  }

  async noneWithLockTimeout(query: string, lockTimeoutMs: number): Promise<null> {
    const client = await this.$pool.connect();
    let destroyClient = false;
    try {
      await queryWithLockTimeout(client, query, lockTimeoutMs, () => {
        destroyClient = true;
      });
      return null;
    } finally {
      client.release(destroyClient || undefined);
    }
  }
}

/**
 * PostgreSQL answers COMMIT on an aborted transaction (a statement failed outside any savepoint, and
 * the caller caught it) with a ROLLBACK, not an error. Treat that as the failure it is, so the
 * caller never sees a commit that didn't happen.
 */
export class TransactionRolledBackError extends Error {
  constructor() {
    super('The transaction was rolled back at COMMIT: a statement in it failed earlier and the failure was caught.');
    this.name = 'TransactionRolledBackError';
  }
}

function assertCommitted(result: QueryResult | undefined): void {
  if (result?.command === 'ROLLBACK') throw new TransactionRolledBackError();
}

/** Sends `COMMIT` after the callback, or checks the reply to the one a commit flight already sent. */
async function commit(client: PoolClient, txClient: TransactionClient): Promise<void> {
  const sent = await txClient.flightCommit;
  if (sent) {
    if ('error' in sent) throw sent.error;
    assertCommitted(sent.result);
    return;
  }
  txClient.assertWithinDeadline();
  assertCommitted(await client.query('COMMIT'));
}

/**
 * Whether the server answered a commit flight's `COMMIT`. It then ended the transaction, committed
 * or (tag `ROLLBACK`) rolled back, and the connection is idle, so there is nothing to roll back.
 */
async function endedByFlight(txClient: TransactionClient): Promise<boolean> {
  const sent = await txClient.flightCommit;
  return sent !== undefined && !('error' in sent);
}

/** Whether `pg` sends `value` as it is: an object would go through `JSON.stringify` or `toPostgres`, which can throw. */
function isSerialized(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(isSerialized);
  return value === null || typeof value !== 'object' || isPlainDate(value) || ArrayBuffer.isView(value);
}

/** A `Date` whose methods `pg` calls to encode it are `Date`'s own, so encoding it cannot throw. */
function isPlainDate(value: object): boolean {
  return types.isDate(value) && Object.getPrototypeOf(value) === Date.prototype && Reflect.ownKeys(value).length === 0;
}

/**
 * `pg`'s encoder for bind parameters: the `utils.prepareValue` its client passes to bind as
 * `valueMapper`, reached through the package's default export.
 */
const prepareValue = (pg as unknown as { utils?: { prepareValue?: (value: unknown) => unknown } }).utils?.prepareValue;

/**
 * A commit flight's values, encoded now as `pg` would encode them at bind, so a value that cannot be
 * encoded throws before anything is sent rather than after the other statements and `COMMIT` went
 * out. `pg` sends the encoded values (strings, buffers, `null`) unchanged, so nothing changes on the
 * wire. Without the encoder (another `pg` version) the values go as they are, behind the type check.
 */
function encodeCommitValues(values: QueryValues | undefined): QueryValues | undefined {
  if (values === undefined || !prepareValue) return values;
  return values.map(value => prepareValue(value));
}

/**
 * A commit-flight statement's values, checked and encoded, or the error that refuses the statement.
 * Every way the check can fail, a throw from the check itself included (a cyclic array overflows the
 * stack), comes back as an error, so the caller keeps it like any other refusal.
 */
function checkCommitValues(values: QueryValues | undefined): { values: QueryValues | undefined } | { error: Error } {
  try {
    // pg refuses values that are not an array on the client side, without telling the server.
    if ((values !== undefined && !Array.isArray(values)) || !isSerialized(values)) {
      return {
        error: new Error(
          'A commit flight takes only values pg sends as they are (strings, numbers, booleans, dates, buffers, null, and arrays of these). Serialize objects before the flight.',
        ),
      };
    }
    return { values: encodeCommitValues(values) };
  } catch (cause) {
    return { error: new Error('A commit flight could not check or encode a value before sending it.', { cause }) };
  }
}

/**
 * Transaction client that wraps a PoolClient for executing queries within a transaction.
 *
 * Query methods are serialized through a tail promise (same pattern as
 * PinnedClientAdapter). Callers such as memory.updateMessages historically
 * did `queries.push(t.none(...))` then `await t.batch(queries)` — each
 * `t.none()` is async and starts `client.query` immediately, so by the time
 * batch runs, N queries are already in flight on one PoolClient. pg@8 queues
 * those internally and emits a DeprecationWarning; pg@9 will throw.
 * (#20820)
 */
export class TransactionClient implements TxClient {
  /**
   * Serialization tail. Without this gate, concurrent t.none()/t.query()
   * from Promise.all / batch land on the same PoolClient at once.
   */
  #tail: Promise<void> = Promise.resolve();
  #error: { value: unknown } | undefined;
  /** When the clock was read for the timeouts now set, while they may be reused; see {@link TransactionTimeoutOptions}. */
  #timeoutsReadAt: number | undefined;
  /** Whether a flight's statements go to the socket at once instead of through the tail. */
  readonly #direct: boolean;
  #flight: Flight | undefined;
  /** Settles with the open flight, so `drain()` also covers statements a flight has not issued yet. */
  #flightSettled: Promise<void> = Promise.resolve();
  /** `BEGIN` while its reply has not been checked. */
  #begin: Promise<unknown> | undefined;
  /** A `BEGIN` sent without waiting that failed: nothing more may be sent, it would run outside any transaction. */
  #beginFailure: { error: unknown } | undefined;
  /** The reply to the `COMMIT` a commit flight sent; after it the transaction takes no statement. */
  #flightCommit: Promise<CommitReply> | undefined;
  /** Savepoints open now; a commit flight would end the whole transaction under them. */
  #openSavepoints = 0;
  #statementCount = 0;

  get statementCount(): number {
    return this.#statementCount;
  }

  /**
   * `options.begin` is a `BEGIN` sent without waiting for its reply; every result of a statement sent
   * before that reply was checked waits for it and fails with its error. `options.sequential` keeps
   * flights one statement at a time even on a pipelined connection.
   */
  constructor(
    private readonly client: PoolClient,
    private readonly deadlineAt?: number,
    private readonly timeoutHeadroomMs = 0,
    options: { sequential?: boolean; begin?: Promise<unknown> } = {},
  ) {
    const begin = options.begin;
    if (begin) {
      this.#begin = begin;
      void begin.then(
        () => {
          if (this.#begin === begin) this.#begin = undefined;
        },
        (error: unknown) => {
          this.#beginFailure = { error };
        },
      );
    }
    // A deadline sets the timeouts before each statement, so its statements stay one at a time.
    this.#direct = !options.sequential && deadlineAt === undefined && isPipelined(client);
    const statement =
      <T>(read: (result: QueryResult, query: string) => T) =>
      (query: string, values?: QueryValues): Promise<T> =>
        this.#statement(query, values, read, 'trusted');
    const trusted = {
      none: statement(() => null),
      one: statement(oneRow),
      oneOrNone: statement(oneOrNoneRow),
      any: statement(result => result.rows),
      manyOrNone: statement(result => result.rows),
      many: statement(manyRows),
      query: statement(result => result),
      batch: promises => this.batch(promises),
      flight: (fn, flightOptions) => this.flight(fn, flightOptions),
    } as TxClient;
    trustedViews.set(this, trusted);
    if (this.#direct) {
      directFlights.add(this);
      directFlights.add(trusted);
    }
  }

  /** The reply to the `COMMIT` a commit flight sent, or `undefined` when no flight sent one. */
  get flightCommit(): Promise<CommitReply> | undefined {
    return this.#flightCommit;
  }

  /** Throws {@link TransactionDeadlineError} once the transaction's deadline has passed. */
  assertWithinDeadline(): void {
    if (this.deadlineAt !== undefined && remainingMs(this.deadlineAt) <= 0) throw new TransactionDeadlineError();
  }

  /** One statement, bounded by what is left of the deadline (statement time and lock waits). */
  async #run(query: string, values?: QueryValues, kind: StatementKind = 'caller'): Promise<QueryResult> {
    if (this.deadlineAt === undefined) return this.#send(query, values, kind);
    if (!this.#timeoutsReusable()) await this.#setTimeouts(this.deadlineAt);
    // Setting the timeouts is itself a round trip; don't send the statement if it used up the rest.
    this.assertWithinDeadline();
    try {
      if (kind !== 'control') this.#statementCount++;
      return await this.client.query(query, values);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && DEADLINE_SQLSTATES.has(code))
        throw new TransactionDeadlineError({ cause: error });
      throw error;
    } finally {
      // A caller's SQL may change the timeouts where no text shows it (a function, a `DO` block),
      // so only this package's own SQL reuses them, and not after its own rollback or reset.
      if (kind === 'caller' || MAY_CHANGE_TIMEOUTS.test(query)) this.#timeoutsReadAt = undefined;
    }
  }

  /**
   * Sends a statement now. Behind a `BEGIN` sent without waiting, statements run in autocommit when
   * `BEGIN` failed, so no result may reach the caller before its reply was checked. That reply
   * arrives first, so the wait costs nothing. Once `BEGIN` failed, nothing more is sent: a statement
   * queued behind the first ones would run, and commit, outside any transaction.
   */
  #send(query: string, values: QueryValues | undefined, kind: StatementKind): Promise<QueryResult> {
    if (this.#beginFailure) return Promise.reject(this.#beginFailure.error);
    if (kind !== 'control') this.#statementCount++;
    const sent = this.client.query(query, values);
    const begin = this.#begin;
    if (!begin) return sent;
    sent.catch(() => undefined);
    return begin.then(() => sent);
  }

  #timeoutsReusable(): boolean {
    if (this.#timeoutsReadAt === undefined) return false;
    const age = Date.now() - this.#timeoutsReadAt;
    return age >= 0 && age < this.timeoutHeadroomMs;
  }

  async #setTimeouts(deadlineAt: number): Promise<void> {
    this.#timeoutsReadAt = undefined;
    const readAt = Date.now();
    const left = Math.ceil(deadlineAt - readAt);
    if (left <= 0) throw new TransactionDeadlineError();
    const headroom = this.timeoutHeadroomMs;
    const reusable = headroom > 0 && left > 2 * headroom;
    const bound = reusable ? left - headroom : left;
    await this.client.query(`SET LOCAL statement_timeout = ${bound}; SET LOCAL lock_timeout = ${bound}`);
    // Aged from before the round trip, so a refresh that took the headroom is never reused.
    if (reusable) this.#timeoutsReadAt = readAt;
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(fn);
    this.#tail = next.then(
      () => undefined,
      error => {
        this.#error ??= { value: error };
      },
    );
    return next;
  }

  /**
   * Wait until every enqueued query has settled and surface the first failure.
   * PoolAdapter / PinnedClientAdapter call this before COMMIT/ROLLBACK so
   * those control statements never overlap in-flight work on the same client.
   */
  async drain(): Promise<void> {
    await this.#flightSettled;
    await this.#tail;
    this.#throwKeptError();
  }

  #throwKeptError(): void {
    if (this.#error) {
      const { value } = this.#error;
      this.#error = undefined;
      throw value;
    }
  }

  /**
   * Runs `callback` inside a savepoint. When it fails, the transaction rolls back to the savepoint
   * and stays usable, so its failure isn't kept for COMMIT; the caller gets it.
   */
  async savepoint<T>(name: string, callback: () => Promise<T>): Promise<T> {
    // drain() waits for the open flight, which would wait for this savepoint.
    if (this.#flight) {
      throw this.#refuse(new Error('A savepoint cannot run while a flight is open on the same transaction.'));
    }
    this.#openSavepoints++;
    try {
      await this.drain();
      await this.#statement(`SAVEPOINT ${name}`, undefined, () => null, 'control');
      try {
        const result = await callback();
        await this.drain();
        await this.#statement(`RELEASE SAVEPOINT ${name}`, undefined, () => null, 'control');
        return result;
      } catch (error) {
        await this.drain().catch(() => undefined);
        // A commit flight already ended the whole transaction: there is no savepoint to go back to.
        if (this.#flightCommit) throw error;
        // It restores the timeouts set before the savepoint, so set them again before the next statement.
        this.#timeoutsReadAt = undefined;
        // Not bounded by the deadline: it takes no locks, and it keeps the caller's own error.
        await this.#enqueue(() => this.client.query(`ROLLBACK TO SAVEPOINT ${name}`));
        await this.#enqueue(() => this.client.query(`RELEASE SAVEPOINT ${name}`));
        throw error;
      }
    } finally {
      this.#openSavepoints--;
    }
  }

  /**
   * One statement of the transaction. Outside a flight, and in a flight without pipelining, it waits
   * on the tail for the statements before it. In a flight on a pipelined connection it goes to the
   * socket now; the flight puts it back on the tail.
   */
  #statement<T>(
    query: string,
    values: QueryValues | undefined,
    read: (result: QueryResult, query: string) => T,
    kind: StatementKind = 'caller',
  ): Promise<T> {
    if (this.#flightCommit) throw new Error('A commit flight ended this transaction; it takes no more statements.');
    const flight = this.#flight;
    if (flight && !flight.accepting) {
      throw this.#refuse(
        new Error(
          'A flight is open on this transaction: until it settles, only the statements its function issues synchronously can run.',
        ),
      );
    }
    if (flight?.commit) {
      const checked = checkCommitValues(values);
      // Kept here, not only by the flight's catch: fn may catch this itself and return its other statements.
      if ('error' in checked) throw this.#refuse(checked.error);
      values = checked.values;
    }
    let result: Promise<T>;
    if (flight?.direct) result = this.#send(query, values, kind).then(queryResult => read(queryResult, query));
    else if (flight) result = this.#enqueue(() => this.#runFlightMember(flight, query, values, read, kind));
    else result = this.#enqueue(async () => read(await this.#run(query, values, kind), query));
    flight?.statements.push(result);
    return result;
  }

  /**
   * A member of a flight that runs one statement at a time. Once a member failed, the ones behind it
   * are not sent and fail with the same error, as when the statements are awaited one by one: sent,
   * they would only fail with `25P02` inside the aborted transaction.
   */
  async #runFlightMember<T>(
    flight: Flight,
    query: string,
    values: QueryValues | undefined,
    read: (result: QueryResult, query: string) => T,
    kind: StatementKind,
  ): Promise<T> {
    if (flight.failure) throw flight.failure.error;
    try {
      return read(await this.#run(query, values, kind), query);
    } catch (error) {
      flight.failure ??= { error };
      throw error;
    }
  }

  none(query: string, values?: QueryValues): Promise<null> {
    return this.#statement(query, values, () => null);
  }

  one<T = any>(query: string, values?: QueryValues): Promise<T> {
    return this.#statement(query, values, oneRow<T>);
  }

  oneOrNone<T = any>(query: string, values?: QueryValues): Promise<T | null> {
    return this.#statement(query, values, oneOrNoneRow<T>);
  }

  any<T = any>(query: string, values?: QueryValues): Promise<T[]> {
    return this.#statement(query, values, result => result.rows as T[]);
  }

  manyOrNone<T = any>(query: string, values?: QueryValues): Promise<T[]> {
    return this.any<T>(query, values);
  }

  many<T = any>(query: string, values?: QueryValues): Promise<T[]> {
    return this.#statement(query, values, manyRows<T>);
  }

  query(query: string, values?: QueryValues): Promise<QueryResult> {
    return this.#statement(query, values, result => result);
  }

  async batch<T>(promises: Promise<T>[]): Promise<T[]> {
    // Promises are already enqueued (and thus serialized) by the query
    // methods above; awaiting them together is fine.
    return Promise.all(promises);
  }

  flight<const T extends readonly Promise<unknown>[]>(fn: () => T, options?: FlightOptions): Promise<FlightResults<T>> {
    if (this.#flightCommit) {
      return Promise.reject(new Error('A commit flight ended this transaction; it takes no more flights.'));
    }
    if (this.#flight) {
      return Promise.reject(
        this.#refuse(new Error('A flight cannot start while another flight on the same transaction is open.')),
      );
    }
    if (options?.commit && this.#openSavepoints > 0) {
      return Promise.reject(
        new Error('A commit flight cannot run inside a savepoint: its COMMIT would end the whole transaction.'),
      );
    }
    const flight: Flight = { accepting: false, direct: this.#direct, commit: !!options?.commit, statements: [] };
    this.#flight = flight;
    const run = this.#fly(flight, fn).finally(() => {
      this.#flight = undefined;
    });
    this.#flightSettled = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #fly<T extends readonly Promise<unknown>[]>(flight: Flight, fn: () => T): Promise<FlightResults<T>> {
    // On a pipelined connection the flight's statements skip the tail, so the ones queued before
    // the flight must have been sent first.
    await this.#tail;
    // A failure kept from before the flight refuses the commit, and stays kept: a caller that catches
    // this too still gets the rollback from tx's drain(), as without flights.
    if (flight.commit && this.#error) throw this.#error.value;
    // A transaction that sends statements behind an unconfirmed BEGIN promised they write nothing;
    // a commit flight would carry COMMIT, and maybe writes, behind it.
    if (flight.commit && this.#begin) {
      throw this.#refuse(
        new Error('A commit flight cannot run before BEGIN is confirmed: await an earlier statement or flight first.'),
      );
    }
    let members: T | undefined;
    let committing: Promise<CommitReply> | undefined;
    flight.accepting = true;
    try {
      members = fn();
      if (flight.commit) {
        assertCommitMembers(members, flight.statements);
        // With pipelining, COMMIT goes with the statements; the server answers it with ROLLBACK when one failed.
        if (flight.direct) {
          // A refusal fn caught itself is kept, and must stop COMMIT so tx rolls back.
          if (this.#error) throw this.#error.value;
          committing = this.#sendCommit();
        }
      }
    } catch (error) {
      // The statements fn issued stay in the transaction. Keep the error, so a caller that catches it
      // still gets tx's rollback, as for a failed statement, instead of a commit of half a flight.
      if (flight.statements.length) this.#error ??= { value: error };
      // Nothing awaits the members once the flight throws here; a rejecting one would go unhandled.
      for (const member of members ?? []) Promise.resolve(member).catch(() => undefined);
      throw error;
    } finally {
      flight.accepting = false;
      if (flight.direct && (flight.statements.length || committing)) {
        const statements = flight.statements;
        this.#tail = Promise.allSettled([...statements, committing]).then(outcomes => {
          // Kept for drain() in issue order, which is wire order, so the first failure is the server's,
          // not a `25P02` behind it; the flight itself throws by position. The two differ only when a
          // member that checks its statement in JS comes before the failing statement: the flight then
          // throws the check's error and keeps the SQL error. That matches the sequential path, where
          // #enqueue keeps the first statement that failed and never a member's own JS rejection.
          const failed = outcomes.find(outcome => outcome.status === 'rejected');
          if (failed) this.#error ??= { value: failed.reason };
        });
      }
    }
    const outcomes = await Promise.allSettled(members!);
    const failed = outcomes.find(outcome => outcome.status === 'rejected');
    // Without pipelining, COMMIT waits for the statements and is not sent when one failed.
    if (flight.commit && !flight.direct && !failed) {
      // A refusal kept while the flight was open, or a statement failure a member swallowed, stops COMMIT.
      if (this.#error) throw this.#error.value;
      this.assertWithinDeadline();
      committing = this.#sendCommit();
    }
    const reply = await committing;
    if (failed) throw failed.reason;
    if (reply) {
      if ('error' in reply) throw reply.error;
      assertCommitted(reply.result);
    }
    return outcomes.map(outcome => (outcome as PromiseFulfilledResult<unknown>).value) as FlightResults<T>;
  }

  /**
   * An error refusing something while a flight is open, kept so `drain()` rethrows it: the open
   * flight's statements may already be sent, and a caller that catches the refusal must not get a
   * commit of part of the flight.
   */
  #refuse(error: Error): Error {
    if (this.#flight) this.#error ??= { value: error };
    return error;
  }

  /** Sends a commit flight's `COMMIT` behind its statements; from then on the transaction takes no statement. */
  #sendCommit(): Promise<CommitReply> {
    const sent = this.#direct
      ? this.#send('COMMIT', undefined, 'control')
      : this.#enqueue(() => this.#send('COMMIT', undefined, 'control'));
    const reply = sent.then(
      (result): CommitReply => ({ result }),
      (error: unknown): CommitReply => ({ error }),
    );
    this.#flightCommit = reply;
    return reply;
  }
}

type StatementKind = 'caller' | 'trusted' | 'control';

/** A flight in progress: whether it still takes statements, how they are sent, and the ones it issued. */
type Flight = {
  accepting: boolean;
  direct: boolean;
  commit: boolean;
  statements: Promise<unknown>[];
  /** The first member statement that failed, when the flight runs one statement at a time. */
  failure?: { error: unknown };
};

/** The server's reply to a commit flight's `COMMIT`, or the error sending it failed with. */
type CommitReply = { result: QueryResult } | { error: unknown };

/**
 * A commit flight sends `COMMIT` before any member settled, so it may hold only the promises its
 * statements return, one per statement: a check wrapped around a statement could reject after the
 * statement succeeded, and the transaction would still commit.
 */
function assertCommitMembers(members: readonly Promise<unknown>[], statements: readonly Promise<unknown>[]): void {
  const issued = new Set(statements);
  // An index loop, not every(): every() skips the holes of a sparse array.
  let matched = members.length === issued.size;
  for (let index = 0; matched && index < members.length; index++) matched = issued.delete(members[index]!);
  if (!matched) {
    throw new Error(
      'A commit flight must return exactly the promises of the statements it issues, one per statement, with nothing wrapped around them.',
    );
  }
}

function oneRow<T>(result: QueryResult, query: string): T {
  if (result.rows.length === 0) {
    throw new Error(`No data returned from query: ${truncateQuery(query)}`);
  }
  if (result.rows.length > 1) {
    throw new Error(`Multiple rows returned when one was expected: ${truncateQuery(query)}`);
  }
  return result.rows[0] as T;
}

function oneOrNoneRow<T>(result: QueryResult, query: string): T | null {
  if (result.rows.length === 0) {
    return null;
  }
  if (result.rows.length > 1) {
    throw new Error(`Multiple rows returned when one or none was expected: ${truncateQuery(query)}`);
  }
  return result.rows[0] as T;
}

function manyRows<T>(result: QueryResult, query: string): T[] {
  if (result.rows.length === 0) {
    throw new Error(`No data returned from query: ${truncateQuery(query)}`);
  }
  return result.rows as T[];
}

/**
 * DbClient adapter that pins all queries to a single PoolClient.
 *
 * Used during PostgresStore.init() to funnel every domain's DDL through
 * one backend connection. This collapses ~200 per-statement pool checkouts
 * into a single connection acquisition, which:
 *   - removes connection-handshake RTT on remote/managed Postgres
 *   - makes the entire init look like one transaction to a transaction
 *     pooler (PgBouncer/Supabase), avoiding pooler-budget exhaustion
 *   - eliminates inter-statement lock contention by construction (a single
 *     backend serializes statements naturally)
 *
 * The wrapped client is the caller's responsibility to release.
 */
export class PinnedClientAdapter implements DbClient {
  /**
   * Serialization tail. Domain init() methods fire via Promise.all in
   * MastraCompositeStore.#runInit(), so without our own gate every domain's
   * query() lands on the same PoolClient concurrently. pg@8 queues those
   * internally and emits a deprecation warning; pg@9 will throw. Chaining
   * each new query off the previous one's settlement (success or failure)
   * gives us deterministic FIFO ordering at the adapter layer and removes
   * the reliance on pg's internal queue.
   */
  #tail: Promise<unknown> = Promise.resolve();
  #rollbackError: unknown;

  constructor(
    public readonly $pool: Pool,
    private readonly pinnedClient: PoolClient,
    private readonly onRollbackError?: (error: unknown) => void | Promise<void>,
  ) {}

  get shouldDestroyClient(): boolean {
    return this.#rollbackError !== undefined;
  }

  /**
   * Run `fn` after any previously enqueued work on this pinned client has
   * settled. Failures in earlier calls don't poison the queue — we always
   * resume on the next caller's turn.
   */
  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = async () => {
      if (this.shouldDestroyClient) throw this.#rollbackError;
      return fn();
    };
    const next = this.#tail.then(run, run);
    // Swallow rejection on the chained tail so a failing call doesn't
    // leave an unhandled rejection on later enqueues.
    this.#tail = next.catch(() => undefined);
    return next;
  }

  async drain(): Promise<void> {
    await this.#tail;
  }

  connect(): Promise<PoolClient> {
    // No domain init() currently calls connect(), and silently falling
    // back to the pool would bypass pinning. Throw so a future code path
    // that adds a connect()-based init fails loud instead of silently
    // re-introducing the parallel-DDL fan-out we're trying to prevent.
    throw new Error(
      'PinnedClientAdapter.connect() is not supported during PostgresStore.init(). ' +
        'All DDL must flow through the pinned client.',
    );
  }

  none(query: string, values?: QueryValues): Promise<null> {
    return this.#enqueue(async () => {
      await this.pinnedClient.query(query, values);
      return null;
    });
  }

  one<T = any>(query: string, values?: QueryValues): Promise<T> {
    return this.#enqueue(async () => {
      const result = await this.pinnedClient.query(query, values);
      if (result.rows.length === 0) {
        throw new Error(`No data returned from query: ${truncateQuery(query)}`);
      }
      if (result.rows.length > 1) {
        throw new Error(`Multiple rows returned when one was expected: ${truncateQuery(query)}`);
      }
      return result.rows[0] as T;
    });
  }

  oneOrNone<T = any>(query: string, values?: QueryValues): Promise<T | null> {
    return this.#enqueue(async () => {
      const result = await this.pinnedClient.query(query, values);
      if (result.rows.length === 0) {
        return null;
      }
      if (result.rows.length > 1) {
        throw new Error(`Multiple rows returned when one or none was expected: ${truncateQuery(query)}`);
      }
      return result.rows[0] as T;
    });
  }

  any<T = any>(query: string, values?: QueryValues): Promise<T[]> {
    return this.#enqueue(async () => {
      const result = await this.pinnedClient.query(query, values);
      return result.rows as T[];
    });
  }

  manyOrNone<T = any>(query: string, values?: QueryValues): Promise<T[]> {
    return this.any<T>(query, values);
  }

  many<T = any>(query: string, values?: QueryValues): Promise<T[]> {
    return this.#enqueue(async () => {
      const result = await this.pinnedClient.query(query, values);
      if (result.rows.length === 0) {
        throw new Error(`No data returned from query: ${truncateQuery(query)}`);
      }
      return result.rows as T[];
    });
  }

  query(query: string, values?: QueryValues): Promise<QueryResult> {
    return this.#enqueue(() => this.pinnedClient.query(query, values));
  }

  tx<T>(callback: (t: TxClient) => Promise<T>, options?: TxOptions): Promise<T> {
    // Enqueue the entire BEGIN/work/COMMIT block so concurrent callers
    // can't interleave statements inside someone else's transaction.
    return this.#enqueue(async () => {
      // The queue wait counts against the deadline, like a pool wait does for PoolAdapter.
      if (options?.deadlineAt !== undefined && remainingMs(options.deadlineAt) <= 0) {
        throw new TransactionDeadlineError();
      }
      try {
        await this.pinnedClient.query(beginStatement(options));
      } catch (error) {
        this.#rollbackError = error;
        throw error;
      }
      // init() runs through this adapter, off the hot path: its flights stay one statement at a time.
      const txClient = new TransactionClient(this.pinnedClient, options?.deadlineAt, undefined, { sequential: true });
      try {
        const result = await callback(txClient);
        await txClient.drain();
        await commit(this.pinnedClient, txClient);
        return result;
      } catch (error) {
        await txClient.drain().catch(() => undefined);
        if (await endedByFlight(txClient)) throw error;
        try {
          await this.pinnedClient.query('ROLLBACK');
        } catch (rollbackError) {
          this.#rollbackError = rollbackError;
          try {
            if (this.onRollbackError) await this.onRollbackError(rollbackError);
            else console.error('Failed to rollback transaction:', rollbackError);
          } catch {
            // A diagnostic callback must not replace the transaction failure.
          }
        }
        throw error;
      }
    });
  }

  noneWithLockTimeout(query: string, lockTimeoutMs: number): Promise<null> {
    // One queue entry, so no other domain's statement runs under the limit.
    return this.#enqueue(async () => {
      await queryWithLockTimeout(this.pinnedClient, query, lockTimeoutMs, error => {
        this.#rollbackError = error;
      });
      return null;
    });
  }
}

/**
 * DbClient wrapper that routes to an alternate client when one is pinned.
 *
 * Most of the time this just forwards to the underlying PoolAdapter.
 * During PostgresStore.init() we temporarily pin a single-client adapter
 * so every domain's DDL flows through one backend connection.
 */
export class RoutingDbClient implements DbClient, SchemaSnapshotHost {
  #base: DbClient;
  #pinned: DbClient | null = null;
  #schemaSnapshot: SchemaSnapshot | null = null;

  constructor(base: DbClient) {
    this.#base = base;
  }

  /**
   * Catalog snapshot for the current init window, or `null` outside it.
   *
   * It lives here rather than on `PgDB` because every storage domain builds its
   * own `PgDB` over this one shared client — hanging the snapshot off the
   * client means one load serves all of them, and its lifetime lines up exactly
   * with the pinned-init window that `pin()`/`unpin()` already delimit.
   */
  get schemaSnapshot(): SchemaSnapshot | null {
    return this.#schemaSnapshot;
  }

  /** Install (or clear, with `null`) the init-window catalog snapshot. */
  setSchemaSnapshot(snapshot: SchemaSnapshot | null): void {
    this.#schemaSnapshot = snapshot;
  }

  /** Returns the currently active client (pinned if set, otherwise base). */
  private get active(): DbClient {
    return this.#pinned ?? this.#base;
  }

  /**
   * Pin a DbClient so all subsequent calls route through it until unpinned.
   * Throws if a client is already pinned to avoid silent overrides.
   */
  pin(client: DbClient): void {
    if (this.#pinned) {
      throw new Error('RoutingDbClient already has a pinned client');
    }
    this.#pinned = client;
  }

  unpin(): void {
    this.#pinned = null;
  }

  get $pool(): Pool {
    return this.#base.$pool;
  }

  connect(): Promise<PoolClient> {
    return this.active.connect();
  }

  none(query: string, values?: QueryValues): Promise<null> {
    return this.active.none(query, values);
  }

  one<T = any>(query: string, values?: QueryValues): Promise<T> {
    return this.active.one<T>(query, values);
  }

  oneOrNone<T = any>(query: string, values?: QueryValues): Promise<T | null> {
    return this.active.oneOrNone<T>(query, values);
  }

  any<T = any>(query: string, values?: QueryValues): Promise<T[]> {
    return this.active.any<T>(query, values);
  }

  manyOrNone<T = any>(query: string, values?: QueryValues): Promise<T[]> {
    return this.active.manyOrNone<T>(query, values);
  }

  many<T = any>(query: string, values?: QueryValues): Promise<T[]> {
    return this.active.many<T>(query, values);
  }

  query(query: string, values?: QueryValues): Promise<QueryResult> {
    return this.active.query(query, values);
  }

  tx<T>(callback: (t: TxClient) => Promise<T>, options?: TxOptions): Promise<T> {
    return this.active.tx<T>(callback, options);
  }

  noneWithLockTimeout(query: string, lockTimeoutMs: number): Promise<null> {
    const { active } = this;
    return active.noneWithLockTimeout?.(query, lockTimeoutMs) ?? active.none(query);
  }
}
