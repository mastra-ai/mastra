import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { IMastraLogger } from '@mastra/core/logger';
import {
  createStorageErrorId,
  getSqlType,
  TABLE_WORKFLOW_SNAPSHOT,
  TABLE_SPANS,
  TABLE_SCHEMAS,
} from '@mastra/core/storage';
import type {
  KNOWLEDGE_TABLE_NAME,
  TABLE_NAMES,
  TABLE_MEMORY_RUN_FENCES,
  TABLE_WORKFLOW_RUN_OWNERS,
  TABLE_WORKFLOW_RUNS,
  StorageColumn,
} from '@mastra/core/storage';
import { parseSqlIdentifier } from '@mastra/core/utils';
import { createClient } from '../../shared/create-client';
import { gateIfLocalFile } from '../../shared/file-transaction-gate';
import { resetConnectionsAfterBusy } from '../../shared/reset-after-busy-client';
import {
  gateSingleConnectionClient,
  isSingleConnectionDatabase,
  markReadsGated,
} from '../../shared/single-connection-client';
import type { SqliteClient as Client, SqliteInValue as InValue } from './client';
import { withRunFence } from './run-fencing';
import type { RunFenceCheck } from './run-fencing';
import {
  buildSelectColumns,
  createExecuteWriteOperationWithRetry,
  prepareDeleteStatement,
  prepareStatement,
  prepareUpdateStatement,
} from './utils';
import { withClientWriteLock } from './write-lock';

/** Tables retention can prune: the core tables plus the run fencing and storage v2 run tables, which aren't in TABLE_NAMES. */
export type PrunableTable =
  | TABLE_NAMES
  | typeof TABLE_WORKFLOW_RUN_OWNERS
  | typeof TABLE_WORKFLOW_RUNS
  | typeof TABLE_MEMORY_RUN_FENCES;

/**
 * Base configuration options shared across LibSQL domain configurations
 */
export type LibSQLDomainBaseConfig = {
  /** @internal Identifies the physical backend and namespace for keyed Knowledge isolation. */
  storageIsolationKey?: unknown;
  /**
   * The client is a Turso embedded replica (`syncUrl`): reads are served from the local
   * replica, so a write that conflicts with another instance's change syncs before retrying.
   * @internal Set by `LibSQLStore`.
   */
  embeddedReplica?: boolean;
  /**
   * Whether every process that opens this database reads and writes the same rows.
   * @internal Set by `LibSQLStore`, which sees the whole connection config.
   */
  sharedAcrossProcesses?: boolean;
  /**
   * Maximum number of retries for write operations if an SQLITE_BUSY error occurs.
   * @default 5
   */
  maxRetries?: number;
  /**
   * Initial backoff time in milliseconds for retrying write operations on SQLITE_BUSY.
   * The backoff time will double with each retry (exponential backoff).
   * @default 100
   */
  initialBackoffMs?: number;
  /**
   * SQLite `busy_timeout` (in milliseconds) applied to the underlying connection
   * for local (`file:`/`:memory:`) databases. Lets a write wait for a lock to
   * clear instead of failing immediately with `SQLITE_BUSY`. Requires
   * `@libsql/client` >= 0.17.4 (see libsql-client-ts#288/#345). Ignored when an
   * existing `client` is supplied.
   * @default 5000
   */
  connectionTimeoutMs?: number;
};

/**
 * Default SQLite `busy_timeout` (ms) for local LibSQL connections. Chosen to
 * comfortably exceed the write-retry backoff window so contended writes block
 * briefly rather than surfacing as `SQLITE_BUSY` errors.
 */
export const DEFAULT_CONNECTION_TIMEOUT_MS = 5000;

/**
 * Configuration for LibSQL domains - accepts either credentials or an existing client
 */
export type LibSQLDomainConfig =
  | (LibSQLDomainBaseConfig & {
      /** The database connection URL (e.g., "file:local.db", "libsql://...", "file::memory:") */
      url: string;
      /** Optional authentication token for remote databases */
      authToken?: string;
    })
  | (LibSQLDomainBaseConfig & {
      /** An existing LibSQL client instance */
      client: Client;
    });

/**
 * Resolves a LibSQLDomainConfig to a Client instance.
 * Creates a new client if credentials are provided, or returns the existing client.
 *
 * @param config - The domain configuration
 * @returns The resolved LibSQL client
 */
export function resolveClient(config: LibSQLDomainConfig): Client {
  if ('client' in config) {
    return config.client;
  }
  const isLocal = config.url.startsWith('file:') || config.url.includes(':memory:');
  const timeout = config.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS;
  const client = createClient({
    url: config.url,
    ...(config.authToken ? { authToken: config.authToken } : {}),
    // Only local sqlite3 connections honor `busy_timeout`; remote contention is
    // resolved server-side, so passing it there is meaningless.
    ...(isLocal ? { timeout } : {}),
  });
  if (!isLocal) return markReadsGated(client);
  // Wrap a local client the way `LibSQLStore` wraps the one it builds from a url. Another client in
  // this process can open the same file, and a write transaction held here across awaits would
  // otherwise stall it in SQLite's synchronous busy handler: that blocks the event loop, so the
  // transaction holding the lock cannot commit and the blocked call fails on its timeout.
  return isSingleConnectionDatabase({ url: config.url })
    ? gateSingleConnectionClient(client)
    : gateIfLocalFile(resetConnectionsAfterBusy(client, { maxWaitMs: timeout }), config.url, { maxWaitMs: timeout });
}

/**
 * Guard prune batch limits: a non-positive limit deletes nothing while callers'
 * drain checks (`affected < limit`) never fire, which turns the prune loop into
 * an infinite spin. Fail loudly instead.
 */
function assertPositiveLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error(`prune limit must be a positive integer; received ${limit}`);
  }
}

/**
 * Parses JSON object/array text in the table's `jsonb` columns only. A `text` column, such as a
 * span preview of `{}`, must read back as the stored string.
 */
function parseJsonColumns(tableName: TABLE_NAMES, row: Record<string, unknown>): Record<string, unknown> {
  const schema = TABLE_SCHEMAS[tableName];
  return Object.fromEntries(
    Object.entries(row).map(([k, v]) => {
      if (schema[k]?.type !== 'jsonb' || typeof v !== 'string' || !(v.startsWith('{') || v.startsWith('['))) {
        return [k, v];
      }
      try {
        return [k, JSON.parse(v)];
      } catch {
        return [k, v];
      }
    }),
  );
}

/**
 * Shared database layer for the LibSQL domains. It has no logger of its own: every log goes
 * through the owning domain's logger via `getLogger`, so the logger Mastra sets applies here.
 */
export class LibSQLDB {
  private client: Client;
  maxRetries: number;
  initialBackoffMs: number;
  executeWriteOperationWithRetry: <T>(operationFn: () => Promise<T>, operationDescription: string) => Promise<T>;

  /** Cache of actual table columns: tableName -> Promise<Set<columnName>> (stores in-flight promise to coalesce concurrent calls) */
  private tableColumnsCache = new Map<string, Promise<Set<string>>>();

  /** Returns the owning domain's current logger; see the constructor's `getLogger`. */
  readonly #getLogger: () => IMastraLogger;

  /**
   * @param getLogger - Returns the logger of the domain that owns this layer. It is read on
   * every log call, so a logger set on the domain later (by `new Mastra({ logger })` or
   * `mastra.setLogger()`) also covers write retries and failures here (#29885).
   */
  constructor({
    client,
    maxRetries,
    initialBackoffMs,
    getLogger,
  }: {
    client: Client;
    maxRetries?: number;
    initialBackoffMs?: number;
    getLogger: () => IMastraLogger;
  }) {
    this.client = client;
    this.maxRetries = maxRetries ?? 5;
    this.initialBackoffMs = initialBackoffMs ?? 100;
    this.#getLogger = getLogger;

    this.executeWriteOperationWithRetry = createExecuteWriteOperationWithRetry({
      getLogger,
      maxRetries: this.maxRetries,
      initialBackoffMs: this.initialBackoffMs,
    });
  }

  get #logger(): IMastraLogger {
    return this.#getLogger();
  }

  /**
   * Gets the set of column names that actually exist in the database table.
   * Results are cached; the cache is invalidated when alterTable() adds new columns.
   */
  private async getTableColumns(tableName: TABLE_NAMES): Promise<Set<string>> {
    const cached = this.tableColumnsCache.get(tableName);
    if (cached) return cached;

    // Store the in-flight promise so concurrent callers (e.g. Promise.all in doBatchInsert) await the same query
    const promise = (async () => {
      try {
        const sanitizedTable = parseSqlIdentifier(tableName, 'table name');
        const result = await this.client.execute({
          sql: `PRAGMA table_info("${sanitizedTable}")`,
        });

        const columns = new Set((result.rows || []).map((row: any) => row.name as string));
        if (columns.size === 0) {
          this.tableColumnsCache.delete(tableName);
        }
        return columns;
      } catch (error) {
        // Remove rejected promise so transient errors don't stay permanently cached
        this.tableColumnsCache.delete(tableName);
        throw error;
      }
    })();
    this.tableColumnsCache.set(tableName, promise);

    return promise;
  }

  /**
   * Filters a record to only include columns that exist in the actual database table.
   * Unknown columns are silently dropped to ensure forward compatibility.
   */
  private async filterRecordToKnownColumns(
    tableName: TABLE_NAMES,
    record: Record<string, any>,
  ): Promise<Record<string, any>> {
    const knownColumns = await this.getTableColumns(tableName);
    if (knownColumns.size === 0) return record;

    const filtered: Record<string, any> = {};
    for (const [key, value] of Object.entries(record)) {
      if (knownColumns.has(key)) {
        filtered[key] = value;
      }
    }
    return filtered;
  }

  /**
   * Checks if a column exists in the specified table.
   *
   * @param table - The name of the table to check
   * @param column - The name of the column to look for
   * @returns `true` if the column exists in the table, `false` otherwise
   */
  async hasColumn(table: string, column: string): Promise<boolean> {
    const sanitizedTable = parseSqlIdentifier(table, 'table name');
    const result = await this.client.execute({
      sql: `PRAGMA table_info("${sanitizedTable}")`,
    });
    return result.rows?.some((row: any) => row.name === column);
  }

  /**
   * Internal insert implementation without retry logic.
   */
  private async doInsert({
    tableName,
    record,
    check,
  }: {
    tableName: TABLE_NAMES;
    record: Record<string, any>;
    check?: RunFenceCheck;
  }): Promise<void> {
    // Filter out columns that don't exist in the actual database table
    const filteredRecord = await this.filterRecordToKnownColumns(tableName, record);
    if (Object.keys(filteredRecord).length === 0) return; // No known columns after filtering - skip insert
    await withRunFence(this.client, check, writer =>
      writer.execute(
        prepareStatement({
          tableName,
          record: filteredRecord,
        }),
      ),
    );
  }

  /**
   * Inserts or replaces a record in the specified table with automatic retry on lock errors.
   *
   * @param args - The insert arguments
   * @param args.tableName - The name of the table to insert into
   * @param args.record - The record to insert (key-value pairs)
   * @param args.check - The run fence the insert must carry, if any
   */
  public insert(args: { tableName: TABLE_NAMES; record: Record<string, any>; check?: RunFenceCheck }): Promise<void> {
    return this.executeWriteOperationWithRetry(() => this.doInsert(args), `insert into table ${args.tableName}`);
  }

  /**
   * `insert` for a table keyed by `id`, except that an existing row keeps its values in the
   * `preserve` columns. `INSERT OR REPLACE` deletes the old row first, which resets them.
   * Every other column is written as `insert` writes it, so columns missing from `record`
   * get their default. Returns the stored `preserve` columns, or undefined when nothing was
   * written because the existing row has another value in the `match` column.
   */
  public insertPreserving(args: {
    tableName: TABLE_NAMES;
    record: Record<string, any>;
    preserve: string[];
    match: string;
    check?: RunFenceCheck;
  }): Promise<Record<string, unknown> | undefined> {
    return this.executeWriteOperationWithRetry(async () => {
      const filteredRecord = await this.filterRecordToKnownColumns(args.tableName, args.record);
      const knownColumns = await this.getTableColumns(args.tableName);
      const columns = knownColumns.size > 0 ? [...knownColumns] : Object.keys(filteredRecord);
      // Names come from the table's catalog, which can hold columns a user added under any name, so
      // they are quoted rather than validated.
      const updates = columns
        .filter(column => column !== 'id' && !args.preserve.includes(column))
        .map(column => {
          const quoted = `"${column.replaceAll('"', '""')}"`;
          return `${quoted} = excluded.${quoted}`;
        });
      const statement = prepareStatement({ tableName: args.tableName, record: filteredRecord });
      if (!statement.sql.startsWith('INSERT OR REPLACE')) {
        throw new Error(`Unexpected insert statement generated for table ${args.tableName}`);
      }
      // Not quoted: Turso would name the returned columns with their quotes.
      const preserved = args.preserve.filter(column => columns.includes(column));
      // `match` is always among the updated columns, so the update is never empty.
      statement.sql = `${statement.sql.replace('INSERT OR REPLACE', 'INSERT')} ON CONFLICT(id) DO UPDATE SET ${updates.join(
        ', ',
      )} WHERE "${args.match}" = excluded."${args.match}" RETURNING ${['id', ...preserved].join(', ')}`;
      const { rows } = await withRunFence(this.client, args.check, writer => writer.execute(statement));
      return rows[0];
    }, `insert into table ${args.tableName}`);
  }

  /** Inserts a record without replacing an existing primary key. */
  public insertOnly(args: { tableName: TABLE_NAMES; record: Record<string, any> }): Promise<void> {
    return this.executeWriteOperationWithRetry(async () => {
      const filteredRecord = await this.filterRecordToKnownColumns(args.tableName, args.record);
      if (Object.keys(filteredRecord).length === 0) return;
      const statement = prepareStatement({ tableName: args.tableName, record: filteredRecord });
      if (!statement.sql.startsWith('INSERT OR REPLACE')) {
        throw new Error(`Unexpected insert statement generated for table ${args.tableName}`);
      }
      statement.sql = statement.sql.replace('INSERT OR REPLACE', 'INSERT');
      await withClientWriteLock(this.client, () => this.client.execute(statement));
    }, `insert into table ${args.tableName}`);
  }

  /**
   * `insertOnly`, except that a row with the same `conflictColumns` values is left alone instead
   * of failing the insert. Reports whether a row was written. The columns need a primary key or
   * unique index; without one SQLite rejects the statement.
   */
  public insertIfAbsent(args: {
    tableName: TABLE_NAMES;
    record: Record<string, any>;
    conflictColumns: string[];
  }): Promise<boolean> {
    return this.executeWriteOperationWithRetry(async () => {
      const filteredRecord = await this.filterRecordToKnownColumns(args.tableName, args.record);
      if (Object.keys(filteredRecord).length === 0) return false;
      const statement = prepareStatement({ tableName: args.tableName, record: filteredRecord });
      if (!statement.sql.startsWith('INSERT OR REPLACE')) {
        throw new Error(`Unexpected insert statement generated for table ${args.tableName}`);
      }
      const conflictList = args.conflictColumns.map(column => `"${column}"`).join(', ');
      statement.sql = `${statement.sql.replace('INSERT OR REPLACE', 'INSERT')} ON CONFLICT(${conflictList}) DO NOTHING`;
      const result = await withClientWriteLock(this.client, () => this.client.execute(statement));
      return result.rowsAffected > 0;
    }, `insert if absent into table ${args.tableName}`);
  }

  /**
   * Internal update implementation without retry logic.
   */
  private async doUpdate({
    tableName,
    keys,
    data,
  }: {
    tableName: TABLE_NAMES;
    keys: Record<string, any>;
    data: Record<string, any>;
  }): Promise<void> {
    // Filter out columns that don't exist in the actual database table
    const filteredData = await this.filterRecordToKnownColumns(tableName, data);
    if (Object.keys(filteredData).length === 0) return; // Nothing to update after filtering
    await withClientWriteLock(this.client, () =>
      this.client.execute(prepareUpdateStatement({ tableName, updates: filteredData, keys })),
    );
  }

  /**
   * Updates a record in the specified table with automatic retry on lock errors.
   *
   * @param args - The update arguments
   * @param args.tableName - The name of the table to update
   * @param args.keys - The key(s) identifying the record to update
   * @param args.data - The fields to update (key-value pairs)
   */
  public update(args: { tableName: TABLE_NAMES; keys: Record<string, any>; data: Record<string, any> }): Promise<void> {
    return this.executeWriteOperationWithRetry(() => this.doUpdate(args), `update table ${args.tableName}`);
  }

  /**
   * Internal batch insert implementation without retry logic.
   */
  private async doBatchInsert({
    tableName,
    records,
  }: {
    tableName: TABLE_NAMES;
    records: Record<string, any>[];
  }): Promise<void> {
    if (records.length === 0) return;
    // Filter out columns that don't exist in the actual database table
    const filteredRecords = await Promise.all(records.map(r => this.filterRecordToKnownColumns(tableName, r)));
    // Skip records that have no known columns after filtering
    const nonEmptyRecords = filteredRecords.filter(r => Object.keys(r).length > 0);
    if (nonEmptyRecords.length === 0) return;
    const batchStatements = nonEmptyRecords.map(r => prepareStatement({ tableName, record: r }));
    await withClientWriteLock(this.client, () => this.client.batch(batchStatements, 'write'));
  }

  /**
   * Inserts multiple records in a single batch transaction with automatic retry on lock errors.
   *
   * @param args - The batch insert arguments
   * @param args.tableName - The name of the table to insert into
   * @param args.records - Array of records to insert
   * @throws {MastraError} When the batch insert fails after retries
   */
  public async batchInsert(args: { tableName: TABLE_NAMES; records: Record<string, any>[] }): Promise<void> {
    return this.executeWriteOperationWithRetry(
      () => this.doBatchInsert(args),
      `batch insert into table ${args.tableName}`,
    ).catch(error => {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'BATCH_INSERT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            tableName: args.tableName,
          },
        },
        error,
      );
    });
  }

  /**
   * Internal batch update implementation without retry logic.
   * Each record can be updated based on single or composite keys.
   */
  private async doBatchUpdate({
    tableName,
    updates,
  }: {
    tableName: TABLE_NAMES;
    updates: Array<{
      keys: Record<string, any>;
      data: Record<string, any>;
    }>;
  }): Promise<void> {
    if (updates.length === 0) return;

    // Filter out columns that don't exist in the actual database table
    const filteredUpdates: Array<{ keys: Record<string, any>; data: Record<string, any> }> = [];
    for (const { keys, data } of updates) {
      const filteredData = await this.filterRecordToKnownColumns(tableName, data);
      if (Object.keys(filteredData).length > 0) {
        filteredUpdates.push({ keys, data: filteredData });
      }
    }
    if (filteredUpdates.length === 0) return;

    const batchStatements = filteredUpdates.map(({ keys, data }) =>
      prepareUpdateStatement({
        tableName,
        updates: data,
        keys,
      }),
    );

    await withClientWriteLock(this.client, () => this.client.batch(batchStatements, 'write'));
  }

  /**
   * Updates multiple records in a single batch transaction with automatic retry on lock errors.
   * Each record can be updated based on single or composite keys.
   *
   * @param args - The batch update arguments
   * @param args.tableName - The name of the table to update
   * @param args.updates - Array of update operations, each containing keys and data
   * @throws {MastraError} When the batch update fails after retries
   */
  public async batchUpdate(args: {
    tableName: TABLE_NAMES;
    updates: Array<{
      keys: Record<string, any>;
      data: Record<string, any>;
    }>;
  }): Promise<void> {
    return this.executeWriteOperationWithRetry(
      () => this.doBatchUpdate(args),
      `batch update in table ${args.tableName}`,
    ).catch(error => {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'BATCH_UPDATE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            tableName: args.tableName,
          },
        },
        error,
      );
    });
  }

  /**
   * Updates multiple records in one write batch, with the same retry behavior as
   * {@link batchUpdate}. Returns, in input order, whether each update changed a row,
   * so callers can put extra conditions in `keys` (for example `{ endedAt: null }`).
   */
  public async batchUpdateReportingChanges({
    tableName,
    updates,
  }: {
    tableName: TABLE_NAMES;
    updates: Array<{
      keys: Record<string, any>;
      data: Record<string, any>;
    }>;
  }): Promise<boolean[]> {
    return this.executeWriteOperationWithRetry(async () => {
      const changed = updates.map(() => false);
      const statements: ReturnType<typeof prepareUpdateStatement>[] = [];
      const statementIndexes: number[] = [];
      for (const [index, { keys, data }] of updates.entries()) {
        // Filter out columns that don't exist in the actual database table
        const filteredData = await this.filterRecordToKnownColumns(tableName, data);
        if (Object.keys(filteredData).length === 0) continue;
        statements.push(prepareUpdateStatement({ tableName, updates: filteredData, keys }));
        statementIndexes.push(index);
      }
      if (statements.length === 0) return changed;

      const results = await withClientWriteLock(this.client, () => this.client.batch(statements, 'write'));
      results.forEach((result, i) => {
        const index = statementIndexes[i];
        if (index !== undefined) changed[index] = result.rowsAffected > 0;
      });
      return changed;
    }, `batch update in table ${tableName}`).catch(error => {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'BATCH_UPDATE_REPORTING_CHANGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            tableName,
          },
        },
        error,
      );
    });
  }

  /**
   * Internal batch delete implementation without retry logic.
   * Each record can be deleted based on single or composite keys.
   */
  private async doBatchDelete({
    tableName,
    keys,
  }: {
    tableName: TABLE_NAMES;
    keys: Array<Record<string, any>>;
  }): Promise<void> {
    if (keys.length === 0) return;

    const batchStatements = keys.map(keyObj =>
      prepareDeleteStatement({
        tableName,
        keys: keyObj,
      }),
    );

    await withClientWriteLock(this.client, () => this.client.batch(batchStatements, 'write'));
  }

  /**
   * Deletes multiple records in a single batch transaction with automatic retry on lock errors.
   * Each record can be deleted based on single or composite keys.
   *
   * @param args - The batch delete arguments
   * @param args.tableName - The name of the table to delete from
   * @param args.keys - Array of key objects identifying records to delete
   * @throws {MastraError} When the batch delete fails after retries
   */
  public async batchDelete({
    tableName,
    keys,
  }: {
    tableName: TABLE_NAMES;
    keys: Array<Record<string, any>>;
  }): Promise<void> {
    return this.executeWriteOperationWithRetry(
      () => this.doBatchDelete({ tableName, keys }),
      `batch delete from table ${tableName}`,
    ).catch(error => {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'BATCH_DELETE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            tableName,
          },
        },
        error,
      );
    });
  }

  /**
   * Internal single-record delete implementation without retry logic.
   */
  private async doDelete({ tableName, keys }: { tableName: TABLE_NAMES; keys: Record<string, any> }): Promise<void> {
    await withClientWriteLock(this.client, () => this.client.execute(prepareDeleteStatement({ tableName, keys })));
  }

  /**
   * Deletes a single record from the specified table with automatic retry on lock errors.
   *
   * @param args - The delete arguments
   * @param args.tableName - The name of the table to delete from
   * @param args.keys - The key(s) identifying the record to delete
   * @throws {MastraError} When the delete fails after retries
   */
  public async delete(args: { tableName: TABLE_NAMES; keys: Record<string, any> }): Promise<void> {
    return this.executeWriteOperationWithRetry(() => this.doDelete(args), `delete from table ${args.tableName}`).catch(
      error => {
        throw new MastraError(
          {
            id: createStorageErrorId('LIBSQL', 'DELETE', 'FAILED'),
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.THIRD_PARTY,
            details: {
              tableName: args.tableName,
            },
          },
          error,
        );
      },
    );
  }

  /**
   * Selects a single record from the specified table by key(s).
   * Returns the most recently created record if multiple matches exist.
   * Parses `jsonb` column values back to objects/arrays.
   *
   * @typeParam R - The expected return type of the record
   * @param args - The select arguments
   * @param args.tableName - The name of the table to select from
   * @param args.keys - The key(s) identifying the record to select
   * @returns The matching record or `null` if not found
   */
  async select<R>({ tableName, keys }: { tableName: TABLE_NAMES; keys: Record<string, string> }): Promise<R | null> {
    const parsedTableName = parseSqlIdentifier(tableName, 'table name');
    const columns = buildSelectColumns(tableName);

    const parsedKeys = Object.keys(keys).map(key => parseSqlIdentifier(key, 'column name'));

    const conditions = parsedKeys.map(key => `${key} = ?`).join(' AND ');
    const values = Object.values(keys);

    const result = await this.client.execute({
      sql: `SELECT ${columns} FROM ${parsedTableName} WHERE ${conditions} ORDER BY createdAt DESC LIMIT 1`,
      args: values,
    });

    if (!result.rows || result.rows.length === 0) {
      return null;
    }

    return parseJsonColumns(tableName, result.rows[0] ?? {}) as R;
  }

  /**
   * Selects multiple records from the specified table with optional filtering, ordering, and pagination.
   *
   * @typeParam R - The expected return type of each record
   * @param args - The select arguments
   * @param args.tableName - The name of the table to select from
   * @param args.whereClause - Optional WHERE clause with SQL string and arguments
   * @param args.orderBy - Optional ORDER BY clause (e.g., "createdAt DESC")
   * @param args.offset - Optional offset for pagination
   * @param args.limit - Optional limit for pagination
   * @param args.args - Optional additional query arguments
   * @returns Array of matching records
   */
  async selectMany<R>({
    tableName,
    whereClause,
    orderBy,
    offset,
    limit,
    args,
  }: {
    tableName: TABLE_NAMES;
    whereClause?: { sql: string; args: InValue[] };
    orderBy?: string;
    offset?: number;
    limit?: number;
    args?: any[];
  }): Promise<R[]> {
    const parsedTableName = parseSqlIdentifier(tableName, 'table name');
    const columns = buildSelectColumns(tableName);

    let statement = `SELECT ${columns} FROM ${parsedTableName}`;

    if (whereClause?.sql) {
      statement += ` ${whereClause.sql}`;
    }

    if (orderBy) {
      statement += ` ORDER BY ${orderBy}`;
    }

    if (limit) {
      statement += ` LIMIT ${limit}`;
    }

    if (offset) {
      statement += ` OFFSET ${offset}`;
    }

    const result = await this.client.execute({
      sql: statement,
      args: [...(whereClause?.args ?? []), ...(args ?? [])],
    });

    return (result.rows ?? []).map(row => parseJsonColumns(tableName, row ?? {})) as R[];
  }

  /**
   * Returns the total count of records matching the optional WHERE clause.
   *
   * @param args - The count arguments
   * @param args.tableName - The name of the table to count from
   * @param args.whereClause - Optional WHERE clause with SQL string and arguments
   * @returns The total count of matching records
   */
  async selectTotalCount({
    tableName,
    whereClause,
  }: {
    tableName: TABLE_NAMES;
    whereClause?: { sql: string; args: InValue[] };
  }): Promise<number> {
    const parsedTableName = parseSqlIdentifier(tableName, 'table name');

    const statement = `SELECT COUNT(*) as count FROM ${parsedTableName} ${whereClause ? whereClause.sql : ''}`;

    const result = await this.client.execute({
      sql: statement,
      args: whereClause?.args ?? [],
    });

    if (!result.rows || result.rows.length === 0) {
      return 0;
    }

    return (result.rows[0]?.count as number) ?? 0;
  }

  /**
   * Maps a storage column type to its SQLite equivalent.
   */

  protected getSqlType(type: StorageColumn['type']): string {
    switch (type) {
      case 'bigint':
        return 'INTEGER'; // SQLite uses INTEGER for all integer sizes
      case 'timestamp':
        return 'TEXT'; // Store timestamps as ISO strings in SQLite
      case 'float':
        return 'REAL'; // SQLite's floating point type
      case 'boolean':
        return 'INTEGER'; // SQLite uses 0/1 for booleans
      case 'jsonb':
        return 'TEXT'; // SQLite: column stores TEXT, we use jsonb()/json() functions for binary optimization
      default:
        return getSqlType(type); // text, integer, uuid all map correctly
    }
  }

  /**
   * Creates a table if it doesn't exist based on the provided schema.
   *
   * @param args - The create table arguments
   * @param args.tableName - The name of the table to create
   * @param args.schema - The schema definition for the table columns
   */
  async createTable({
    tableName,
    schema,
    compositePrimaryKey,
    executor = this.client,
  }: {
    tableName: TABLE_NAMES | KNOWLEDGE_TABLE_NAME;
    schema: Record<string, StorageColumn>;
    compositePrimaryKey?: string[];
    executor?: Pick<Client, 'execute'>;
  }): Promise<void> {
    try {
      const parsedTableName = parseSqlIdentifier(tableName, 'table name');

      // Validate composite PK columns exist in schema
      if (compositePrimaryKey) {
        for (const col of compositePrimaryKey) {
          if (!(col in schema)) {
            throw new Error(`compositePrimaryKey column "${col}" does not exist in schema for table "${tableName}"`);
          }
        }
      }

      const compositePKSet = compositePrimaryKey ? new Set(compositePrimaryKey) : null;

      // Build column definitions
      const columnDefinitions = Object.entries(schema).map(([colName, colDef]) => {
        const type = this.getSqlType(colDef.type);
        const nullable = colDef.nullable === false ? 'NOT NULL' : '';
        // Skip per-column PRIMARY KEY if column is part of composite PK
        const primaryKey = colDef.primaryKey && !compositePKSet?.has(colName) ? 'PRIMARY KEY' : '';
        return `"${colName}" ${type} ${nullable} ${primaryKey}`.trim();
      });

      // Add table-level constraints
      const tableConstraints: string[] = [];

      if (compositePrimaryKey) {
        const pkCols = compositePrimaryKey.map(c => `"${c}"`).join(', ');
        tableConstraints.push(`PRIMARY KEY (${pkCols})`);
      }

      if (tableName === TABLE_WORKFLOW_SNAPSHOT) {
        tableConstraints.push('UNIQUE (workflow_name, run_id)');
      }
      if (tableName === TABLE_SPANS) {
        tableConstraints.push('UNIQUE (spanId, traceId)');
      }

      const allDefinitions = [...columnDefinitions, ...tableConstraints].join(',\n  ');

      const sql = `CREATE TABLE IF NOT EXISTS ${parsedTableName} (\n  ${allDefinitions}\n)`;

      await executor.execute(sql);
      this.#logger.debug(`LibSQLDB: Created table ${tableName}`);

      // Run migrations for Spans table to add any new columns
      if (tableName === TABLE_SPANS) {
        await this.migrateSpansTable();
      }
    } catch (error) {
      // Rethrow MastraError (especially for migration required errors) - these must stop init
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'CREATE_TABLE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { tableName },
        },
        error,
      );
    } finally {
      this.tableColumnsCache.delete(tableName);
    }
  }

  /**
   * Migrates the spans table schema from OLD_SPAN_SCHEMA to current SPAN_SCHEMA.
   * This adds new columns that don't exist in old schema and ensures required indexes exist.
   */
  private async migrateSpansTable(): Promise<void> {
    const schema = TABLE_SCHEMAS[TABLE_SPANS];

    try {
      // Add any columns from current schema that don't exist in the database
      const existingColumnsRaw = await this.getTableColumns(TABLE_SPANS);
      const existingColumns = new Set([...existingColumnsRaw].map(column => column.toLowerCase()));
      let addedColumns = false;
      for (const [columnName, columnDef] of Object.entries(schema)) {
        if (!existingColumns.has(columnName.toLowerCase())) {
          const sqlType = this.getSqlType(columnDef.type);
          // For new columns, use nullable (no default needed) since existing rows will have NULL
          const alterSql = `ALTER TABLE "${TABLE_SPANS}" ADD COLUMN "${columnName}" ${sqlType}`;
          await this.client.execute(alterSql);
          addedColumns = true;
          this.#logger.debug(`LibSQLDB: Added column '${columnName}' to ${TABLE_SPANS}`);
        }
      }
      if (addedColumns) {
        this.tableColumnsCache.delete(TABLE_SPANS);
      }

      // Check if unique index already exists - if so, skip migration
      // This avoids running expensive queries on every init after migration is complete
      const indexExists = await this.spansUniqueIndexExists();
      if (!indexExists) {
        // Check for duplicates before attempting to create unique index
        const duplicateInfo = await this.checkForDuplicateSpans();
        if (duplicateInfo.hasDuplicates) {
          // Duplicates exist - throw error requiring manual migration
          const errorMessage =
            `\n` +
            `===========================================================================\n` +
            `MIGRATION REQUIRED: Duplicate spans detected in ${TABLE_SPANS}\n` +
            `===========================================================================\n` +
            `\n` +
            `Found ${duplicateInfo.duplicateCount} duplicate (traceId, spanId) combinations.\n` +
            `\n` +
            `The spans table requires a unique constraint on (traceId, spanId), but your\n` +
            `database contains duplicate entries that must be resolved first.\n` +
            `\n` +
            `To fix this, run the manual migration command:\n` +
            `\n` +
            `  npx mastra migrate\n` +
            `\n` +
            `This command will:\n` +
            `  1. Remove duplicate spans (keeping the most complete/recent version)\n` +
            `  2. Add the required unique constraint\n` +
            `\n` +
            `Note: This migration may take some time for large tables.\n` +
            `===========================================================================\n`;

          throw new MastraError({
            id: createStorageErrorId('LIBSQL', 'MIGRATION_REQUIRED', 'DUPLICATE_SPANS'),
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.USER,
            text: errorMessage,
          });
        } else {
          // No duplicates - safe to create unique index directly
          await this.client.execute(
            `CREATE UNIQUE INDEX IF NOT EXISTS "mastra_ai_spans_spanid_traceid_idx" ON "${TABLE_SPANS}" ("spanId", "traceId")`,
          );
          this.#logger.debug(`LibSQLDB: Created unique index on (spanId, traceId) for ${TABLE_SPANS}`);
        }
      }

      // Ensure read indexes for the built-in trace list/detail queries exist.
      // These are created idempotently on every init (cheap metadata no-op once present)
      // and outside the unique-index guard above so existing/migrated databases also gain
      // them. Without these, the default trace-list query
      // (WHERE parentSpanId IS NULL ORDER BY startedAt DESC) and the trace-detail query
      // (WHERE traceId = ? ORDER BY startedAt ASC) full-scan the table and build a
      // temporary B-tree for ordering. The thread index serves the trace list filtered
      // by thread, which otherwise scans every root span to find one thread's traces.
      await this.client.execute(
        `CREATE INDEX IF NOT EXISTS "mastra_ai_spans_roots_started_at_idx" ON "${TABLE_SPANS}" ("startedAt" DESC) WHERE "parentSpanId" IS NULL`,
      );
      await this.client.execute(
        `CREATE INDEX IF NOT EXISTS "mastra_ai_spans_trace_started_at_idx" ON "${TABLE_SPANS}" ("traceId", "startedAt")`,
      );
      // Last, so a failed build of this newer index cannot skip the ones above.
      await this.client.execute(
        `CREATE INDEX IF NOT EXISTS "mastra_ai_spans_roots_thread_started_at_idx" ON "${TABLE_SPANS}" ("threadId", "startedAt" DESC) WHERE "parentSpanId" IS NULL`,
      );
      this.#logger.debug(`LibSQLDB: Ensured trace read indexes for ${TABLE_SPANS}`);

      this.#logger.info(`LibSQLDB: Migration completed for ${TABLE_SPANS}`);
    } catch (error) {
      // Rethrow MastraError (especially for migration required errors) - these must stop init
      if (error instanceof MastraError) {
        throw error;
      }
      // Log warning but don't fail for other errors - schema migrations should be best-effort
      this.#logger.warn(`LibSQLDB: Failed to migrate spans table ${TABLE_SPANS}:`, error);
    }
  }

  /**
   * Checks if the unique index on (spanId, traceId) already exists on the spans table.
   * Used to skip deduplication when the index already exists (migration already complete).
   */
  private async spansUniqueIndexExists(): Promise<boolean> {
    try {
      const result = await this.client.execute(
        `SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'mastra_ai_spans_spanid_traceid_idx'`,
      );
      return (result.rows?.length ?? 0) > 0;
    } catch {
      // If we can't check indexes (e.g., table doesn't exist), assume index doesn't exist
      return false;
    }
  }

  /**
   * Checks for duplicate (traceId, spanId) combinations in the spans table.
   * Returns information about duplicates for logging/CLI purposes.
   */
  private async checkForDuplicateSpans(): Promise<{
    hasDuplicates: boolean;
    duplicateCount: number;
  }> {
    try {
      const result = await this.client.execute(`
        SELECT COUNT(*) as duplicate_count FROM (
          SELECT "spanId", "traceId"
          FROM "${TABLE_SPANS}"
          GROUP BY "spanId", "traceId"
          HAVING COUNT(*) > 1
        )
      `);

      const duplicateCount = Number(result.rows?.[0]?.duplicate_count ?? 0);
      return {
        hasDuplicates: duplicateCount > 0,
        duplicateCount,
      };
    } catch (error) {
      // If table doesn't exist or other error, assume no duplicates
      this.#logger.debug(`LibSQLDB: Could not check for duplicates: ${error}`);
      return { hasDuplicates: false, duplicateCount: 0 };
    }
  }

  /**
   * Manually run the spans migration to deduplicate and add the unique constraint.
   * This is intended to be called from the CLI when duplicates are detected.
   *
   * @returns Migration result with status and details
   */
  async migrateSpans(): Promise<{
    success: boolean;
    alreadyMigrated: boolean;
    duplicatesRemoved: number;
    message: string;
  }> {
    // Check if already migrated
    const indexExists = await this.spansUniqueIndexExists();
    if (indexExists) {
      return {
        success: true,
        alreadyMigrated: true,
        duplicatesRemoved: 0,
        message: `Migration already complete. Unique index exists on ${TABLE_SPANS}.`,
      };
    }

    // Check for duplicates
    const duplicateInfo = await this.checkForDuplicateSpans();

    if (duplicateInfo.hasDuplicates) {
      this.#logger.info(
        `Found ${duplicateInfo.duplicateCount} duplicate (traceId, spanId) combinations. Starting deduplication...`,
      );

      // Run deduplication
      await this.deduplicateSpans();
    } else {
      this.#logger.info(`No duplicate spans found.`);
    }

    // Add unique index
    await this.client.execute(
      `CREATE UNIQUE INDEX IF NOT EXISTS "mastra_ai_spans_spanid_traceid_idx" ON "${TABLE_SPANS}" ("spanId", "traceId")`,
    );

    return {
      success: true,
      alreadyMigrated: false,
      duplicatesRemoved: duplicateInfo.duplicateCount,
      message: duplicateInfo.hasDuplicates
        ? `Migration complete. Removed duplicates and added unique index to ${TABLE_SPANS}.`
        : `Migration complete. Added unique index to ${TABLE_SPANS}.`,
    };
  }

  /**
   * Check migration status for the spans table.
   * Returns information about whether migration is needed.
   */
  async checkSpansMigrationStatus(): Promise<{
    needsMigration: boolean;
    hasDuplicates: boolean;
    duplicateCount: number;
    constraintExists: boolean;
    tableName: string;
  }> {
    const indexExists = await this.spansUniqueIndexExists();

    if (indexExists) {
      return {
        needsMigration: false,
        hasDuplicates: false,
        duplicateCount: 0,
        constraintExists: true,
        tableName: TABLE_SPANS,
      };
    }

    const duplicateInfo = await this.checkForDuplicateSpans();
    return {
      needsMigration: true,
      hasDuplicates: duplicateInfo.hasDuplicates,
      duplicateCount: duplicateInfo.duplicateCount,
      constraintExists: false,
      tableName: TABLE_SPANS,
    };
  }

  /**
   * Deduplicates spans table by removing duplicate (spanId, traceId) combinations.
   * Keeps the "best" record for each duplicate group based on:
   * 1. Completed spans (endedAt IS NOT NULL) over incomplete ones
   * 2. Most recently updated (updatedAt DESC)
   * 3. Most recently created (createdAt DESC) as tiebreaker
   */
  private async deduplicateSpans(): Promise<void> {
    try {
      // Check if there are any duplicates first
      const duplicateCheck = await this.client.execute(`
        SELECT COUNT(*) as duplicate_count FROM (
          SELECT "spanId", "traceId"
          FROM "${TABLE_SPANS}"
          GROUP BY "spanId", "traceId"
          HAVING COUNT(*) > 1
        )
      `);

      const duplicateCount = Number(duplicateCheck.rows?.[0]?.duplicate_count ?? 0);
      if (duplicateCount === 0) {
        this.#logger.debug(`LibSQLDB: No duplicate spans found, skipping deduplication`);
        return;
      }

      this.#logger.warn(`LibSQLDB: Found ${duplicateCount} duplicate (spanId, traceId) combinations, deduplicating...`);

      // Delete duplicate spans, keeping the "best" record for each (spanId, traceId) pair.
      // Priority: completed spans > most recently updated > most recently created
      // Uses rowid for SQLite's internal row identifier to delete specific rows
      const deleteResult = await this.client.execute(`
        DELETE FROM "${TABLE_SPANS}"
        WHERE rowid NOT IN (
          SELECT MIN(best_rowid) FROM (
            SELECT
              rowid as best_rowid,
              "spanId",
              "traceId",
              ROW_NUMBER() OVER (
                PARTITION BY "spanId", "traceId"
                ORDER BY
                  CASE WHEN "endedAt" IS NOT NULL THEN 0 ELSE 1 END,
                  "updatedAt" DESC,
                  "createdAt" DESC
              ) as rn
            FROM "${TABLE_SPANS}"
          ) ranked
          WHERE rn = 1
          GROUP BY "spanId", "traceId"
        )
        AND ("spanId", "traceId") IN (
          SELECT "spanId", "traceId"
          FROM "${TABLE_SPANS}"
          GROUP BY "spanId", "traceId"
          HAVING COUNT(*) > 1
        )
      `);

      const deletedCount = deleteResult.rowsAffected ?? 0;
      this.#logger.warn(`LibSQLDB: Deleted ${deletedCount} duplicate span records`);
    } catch (error) {
      // Log but continue - deduplication should be best-effort
      this.#logger.warn(`LibSQLDB: Failed to deduplicate spans:`, error);
    }
  }

  /**
   * Gets a default value for a column type (used when adding NOT NULL columns).
   */
  private getDefaultValue(type: StorageColumn['type']): string {
    switch (type) {
      case 'text':
      case 'uuid':
        return "DEFAULT ''";
      case 'integer':
      case 'bigint':
      case 'float':
        return 'DEFAULT 0';
      case 'boolean':
        return 'DEFAULT 0';
      case 'jsonb':
        return "DEFAULT '{}'";
      case 'timestamp':
        return 'DEFAULT CURRENT_TIMESTAMP';
      default:
        return "DEFAULT ''";
    }
  }

  /**
   * Alters an existing table to add missing columns.
   * Used for schema migrations when new columns are added.
   *
   * @param args - The alter table arguments
   * @param args.tableName - The name of the table to alter
   * @param args.schema - The full schema definition for the table
   * @param args.ifNotExists - Array of column names to add if they don't exist
   */
  async alterTable({
    tableName,
    schema,
    ifNotExists,
  }: {
    tableName: TABLE_NAMES | KNOWLEDGE_TABLE_NAME;
    schema: Record<string, StorageColumn>;
    ifNotExists: string[];
  }): Promise<void> {
    const parsedTableName = parseSqlIdentifier(tableName, 'table name');

    try {
      // Get existing columns
      const tableInfo = await this.client.execute({
        sql: `PRAGMA table_info("${parsedTableName}")`,
      });
      const existingColumns = new Set((tableInfo.rows || []).map((row: any) => row.name?.toLowerCase()));

      // Add missing columns
      for (const columnName of ifNotExists) {
        if (!existingColumns.has(columnName.toLowerCase()) && schema[columnName]) {
          const columnDef = schema[columnName];
          const sqlType = this.getSqlType(columnDef.type);
          // SQLite requires constant defaults for ALTER TABLE ADD COLUMN.
          // Nullable columns use DEFAULT NULL; non-nullable use the type's default.
          const defaultValue = columnDef.nullable ? 'DEFAULT NULL' : this.getDefaultValue(columnDef.type);

          // SQLite has no ADD COLUMN IF NOT EXISTS. Another connection can add the column
          // between the check above and this ALTER, in which case the column exists.
          const alterSql = `ALTER TABLE ${parsedTableName} ADD COLUMN "${columnName}" ${sqlType} ${defaultValue}`;
          try {
            await this.client.execute(alterSql);
            this.#logger.debug(`LibSQLDB: Added column ${columnName} to table ${tableName}`);
          } catch (error) {
            if (!(error instanceof Error && /duplicate column name/i.test(error.message))) throw error;
          }
        }
      }
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'ALTER_TABLE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { tableName },
        },
        error,
      );
    } finally {
      // Invalidate cached columns after DDL completes so concurrent writers see the new schema
      this.tableColumnsCache.delete(tableName);
    }
  }

  /**
   * Deletes all records from the specified table.
   * Errors are logged but not thrown.
   *
   * @param args - The delete arguments
   * @param args.tableName - The name of the table to clear
   */
  async deleteData({ tableName }: { tableName: TABLE_NAMES }): Promise<void> {
    const parsedTableName = parseSqlIdentifier(tableName, 'table name');
    try {
      await withClientWriteLock(this.client, () => this.client.execute(`DELETE FROM ${parsedTableName}`));
    } catch (e) {
      const mastraError = new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'CLEAR_TABLE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            tableName,
          },
        },
        e,
      );
      this.#logger.trackException?.(mastraError);
      this.#logger.error?.(mastraError.toString());
    }
  }

  // ---------------------------------------------------------------------------
  // Retention helpers (prune)
  //
  // Low-level SQL primitives the memory and observability domains build their
  // `prune()` on, plus a plain user-invoked `VACUUM`. Keeping the SQL here
  // reuses the existing write-lock + retry machinery and keeps identifier
  // parsing in one place.
  // ---------------------------------------------------------------------------

  /**
   * Delete up to `limit` of the oldest rows whose `column` timestamp is strictly
   * before `cutoffMs`, in a single bounded statement. Returns the number of rows
   * removed so the caller can decide whether more batches remain.
   *
   * Deletes by `rowid` so the range scan is bounded by LIMIT and the write set
   * stays small — short locks, bounded WAL growth. Requires an index on
   * `column` to be fast at scale (see ensureIndex).
   */
  async pruneBatch({
    tableName,
    column,
    cutoff,
    limit,
  }: {
    tableName: PrunableTable;
    column: string;
    /**
     * Exclusive upper bound for the anchor column. Must match the column's
     * stored type — the memory/observability timestamp anchors are stored as
     * ISO-8601 strings, which sort lexicographically in chronological order, so
     * the caller passes an ISO string cutoff.
     */
    cutoff: string | number;
    limit: number;
  }): Promise<number> {
    assertPositiveLimit(limit);
    const parsedTable = parseSqlIdentifier(tableName, 'table name');
    const parsedColumn = parseSqlIdentifier(column, 'column name');
    const sql = `DELETE FROM "${parsedTable}" WHERE rowid IN (SELECT rowid FROM "${parsedTable}" WHERE "${parsedColumn}" < ? LIMIT ?)`;
    const result = await this.executeWriteOperationWithRetry(
      () => withClientWriteLock(this.client, () => this.client.execute({ sql, args: [cutoff, limit] })),
      `prune ${tableName}`,
    );
    return Number(result.rowsAffected ?? 0);
  }

  /**
   * Delete up to `limit` aged parent rows *and* their child rows together, in a
   * single transaction. Used for whole-unit (parent-driven) pruning where
   * children must die with their parent (e.g. an aged experiment and its
   * experiment_results) — deleting per unit means a bound or abort between
   * batches never leaves a parent hollow (kept, but with its children gone) or
   * children orphaned.
   *
   * Both deletes target the same parent set via an identical deterministic
   * subquery (`ORDER BY rowid LIMIT ?`); the batch runs as one write
   * transaction, so the set cannot change between the two statements.
   */
  async pruneUnitsBatch({
    parentTable,
    parentKey,
    parentColumn,
    childTable,
    childForeignKey,
    cutoff,
    limit,
  }: {
    parentTable: TABLE_NAMES;
    parentKey: string;
    parentColumn: string;
    childTable: TABLE_NAMES;
    childForeignKey: string;
    cutoff: string | number;
    limit: number;
  }): Promise<{ parents: number; children: number }> {
    assertPositiveLimit(limit);
    const parsedChild = parseSqlIdentifier(childTable, 'table name');
    const parsedChildFk = parseSqlIdentifier(childForeignKey, 'column name');
    const parsedParent = parseSqlIdentifier(parentTable, 'table name');
    const parsedParentKey = parseSqlIdentifier(parentKey, 'column name');
    const parsedParentColumn = parseSqlIdentifier(parentColumn, 'column name');
    const agedParents =
      `SELECT "${parsedParentKey}" FROM "${parsedParent}" ` +
      `WHERE "${parsedParentColumn}" < ? ORDER BY rowid LIMIT ?`;
    const results = await this.executeWriteOperationWithRetry(
      () =>
        withClientWriteLock(this.client, () =>
          this.client.batch(
            [
              {
                sql: `DELETE FROM "${parsedChild}" WHERE "${parsedChildFk}" IN (${agedParents})`,
                args: [cutoff, limit],
              },
              {
                sql: `DELETE FROM "${parsedParent}" WHERE "${parsedParentKey}" IN (${agedParents})`,
                args: [cutoff, limit],
              },
            ],
            'write',
          ),
        ),
      `prune units ${parentTable}`,
    );
    return {
      children: Number(results[0]?.rowsAffected ?? 0),
      parents: Number(results[1]?.rowsAffected ?? 0),
    };
  }

  /** Create an index if it does not already exist. */
  async ensureIndex({
    indexName,
    tableName,
    column,
  }: {
    indexName: string;
    tableName: PrunableTable;
    column: string;
  }): Promise<void> {
    const parsedTable = parseSqlIdentifier(tableName, 'table name');
    const parsedColumn = parseSqlIdentifier(column, 'column name');
    const parsedIndex = parseSqlIdentifier(indexName, 'index name');
    await this.client.execute(`CREATE INDEX IF NOT EXISTS "${parsedIndex}" ON "${parsedTable}" ("${parsedColumn}")`);
  }
}
