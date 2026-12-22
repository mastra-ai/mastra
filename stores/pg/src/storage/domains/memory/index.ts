import {
  assertActiveObservationsApplied,
  isAppendOnlySince,
  isBufferedChunkCoveredByCursor,
  isBufferedReflectionUnchangedSince,
  maxObservationCursor,
  planReflectionGenerationText,
  withObservationalMemoryLifecycleColumns,
  withBufferedReflectionVerified,
} from '@internal/core/memory';
import type { UpdateActiveObservationsResult, UpdateBufferedObservationsResult } from '@internal/core/memory';
import { MessageList } from '@mastra/core/agent';
import type { MastraMessageContentV2 } from '@mastra/core/agent';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { MastraMessageV1, MastraDBMessage, StorageThreadType } from '@mastra/core/memory';
import {
  assertNotQueueThreadId,
  MemoryStorage,
  normalizePerPage,
  calculatePagination,
  isQueueThreadId,
  OBSERVATIONAL_MEMORY_TABLE_SCHEMA,
  pendingQueueThreadId,
  queuedQueueThreadId,
  takenQueueThreadId,
  RUN_FENCING_TABLE_SCHEMAS,
  TABLE_MEMORY_RUN_FENCES,
  TABLE_MESSAGES,
  TABLE_RESOURCES,
  TABLE_THREADS,
  TABLE_SCHEMAS,
  createStorageErrorId,
  isRunFenceConflictError,
  matchesRunFence,
  resolveRunFence,
  RunFenceConflictError,
  storageMessageMatchesMetadataFilter,
  validateStorageMetadataFilter,
} from '@mastra/core/storage';

/**
 * Local constant for the observational memory table name.
 * Defined locally to avoid a static import that crashes on older @mastra/core
 * versions that don't export TABLE_OBSERVATIONAL_MEMORY.
 */
const OM_TABLE = 'mastra_observational_memory' as const;
/**
 * Newest generation first. Databases written before generation creation was
 * serialized can hold several rows with the same generation; the earliest-created
 * one wins so the active record stays stable across reads.
 */
const OM_GENERATION_ORDER = `"generationCount" DESC, "createdAt" ASC, id ASC`;
/** Lifecycle writes aimed at a retired record follow it to the head at most this many times. */
const OM_MAX_HEAD_HOPS = 3;
const POSTGRES_MAX_BIND_PARAMETERS = 65535;
// Keep in sync with the message INSERT column list in saveMessages.
const MESSAGE_INSERT_BIND_PARAMETERS = 8;
const MAX_MESSAGES_PER_INSERT = Math.floor(POSTGRES_MAX_BIND_PARAMETERS / MESSAGE_INSERT_BIND_PARAMETERS);

/**
 * Columns added to the OM table after its initial release.
 * Used in `alterTable({ ifNotExists })` so that databases created on older
 * versions get the new columns automatically.
 *
 * When you add a column to OBSERVATIONAL_MEMORY_SCHEMA in @mastra/core,
 * you MUST also add it here — the unit test `om-migration-columns.test.ts`
 * will fail otherwise.
 */
export const OM_MIGRATION_COLUMNS: string[] = [
  'observedMessageIds',
  'observedTimezone',
  'bufferedObservations',
  'bufferedObservationTokens',
  'bufferedMessageIds',
  'bufferedReflection',
  'bufferedReflectionTokens',
  'bufferedReflectionInputTokens',
  'reflectedObservationLineCount',
  'bufferedObservationChunks',
  'isBufferingObservation',
  'isBufferingReflection',
  'lastBufferedAtTokens',
  'lastBufferedAtTime',
  'metadata',
  'supersededBy',
];

/**
 * Pending-signal columns of the threads table. They are not part of core's
 * shared table schemas, so `init()` adds them to new and existing tables alike.
 * A queued signal is a message row with a NULL `resourceId` under
 * `pendingQueueThreadId(threadId)` until a run takes it and
 * `takenQueueThreadId(threadId)` after, so it is not part of any thread until
 * `saveMessages` moves it to one.
 */
const SIGNAL_THREAD_COLUMNS: Record<string, StorageColumn> = {
  signalRunId: { type: 'text', nullable: true },
};

/**
 * Lock order of message rows. Every statement that locks several message rows
 * locks them by `id COLLATE "C"`, and `saveMessages` and `updateMessages` write
 * them in the same order, so two writers cannot wait on each other's rows.
 * Thread rows are always locked before message rows.
 */
const MESSAGE_LOCK_ORDER = `id COLLATE "C"`;

/** `items` sorted by `MESSAGE_LOCK_ORDER`: `COLLATE "C"` compares the UTF-8 bytes of the ids. */
function sortInMessageLockOrder<T>(items: T[], idOf: (item: T) => string): T[] {
  return items
    .map(item => ({ item, key: Buffer.from(idOf(item)) }))
    .sort((a, b) => Buffer.compare(a.key, b.key))
    .map(({ item }) => item);
}

/**
 * For transactions that wait for a row lock and then read or write rows another
 * transaction may have changed during the wait. Under a REPEATABLE READ session
 * default the snapshot predates the wait, so later statements would miss those
 * rows or fail with serialization errors.
 */
const READ_COMMITTED: TxOptions = { isolationLevel: 'read committed' };

/**
 * For transactions whose first statements, the ones `BEGIN` may travel with on a pipelined
 * connection, are the fence check and row locks: they write nothing, so a refused `BEGIN` leaves no
 * trace. See {@link TxOptions.readOnlyUntilBegin}.
 */
const READ_ONLY_UNTIL_BEGIN: TxOptions = { readOnlyUntilBegin: true };
const READ_COMMITTED_READ_ONLY_UNTIL_BEGIN: TxOptions = { ...READ_COMMITTED, ...READ_ONLY_UNTIL_BEGIN };

/**
 * Thrown inside `tryAdmitSignalRun`'s transaction to roll it back, then answered from `holder`: admitted when the
 * thread already names the admitting run, refused otherwise (with `inputGone` when an input row was gone).
 */
class SignalRunAdmissionRollback extends Error {
  constructor(
    readonly holder: string | null,
    readonly inputGone = false,
  ) {
    super('signal run admission refused');
  }
}

/** A statement and its values, built before it is sent. */
type SqlStatement = { query: string; values: unknown[] };

/**
 * The OM schema is imported statically above: the peer dependency range
 * (`@mastra/core >= 1.49.0`) guarantees the export exists. This used to be a
 * dynamic `require` guarded by `typeof require === 'function'` for older core
 * versions, but esbuild rewrites the bare `require` identifier in the ESM
 * bundle to a shim that always throws, and the silent catch meant the
 * published ESM build skipped creating the OM table entirely (#18954).
 */
const _omTableSchema: Record<string, Record<string, any>> = {
  ...OBSERVATIONAL_MEMORY_TABLE_SCHEMA,
  [OM_TABLE]: withObservationalMemoryLifecycleColumns(OBSERVATIONAL_MEMORY_TABLE_SCHEMA?.[OM_TABLE])!,
};
import type {
  StorageResourceType,
  StorageListMessagesInput,
  StorageListMessagesByResourceIdInput,
  StorageListMessagesOutput,
  StorageListThreadsInput,
  StorageListThreadsOutput,
  CreateIndexOptions,
  StorageCloneThreadInput,
  StorageCopyThreadOutput,
  ThreadCloneMetadata,
  ObservationalMemoryRecord,
  ObservationalMemoryHistoryOptions,
  BufferedObservationChunk,
  CreateObservationalMemoryInput,
  UpdateActiveObservationsInput,
  UpdateBufferedObservationsInput,
  SwapBufferedToActiveInput,
  SwapBufferedToActiveResult,
  UpdateBufferedReflectionInput,
  SwapBufferedReflectionToActiveInput,
  CreateReflectionGenerationInput,
  UpdateObservationalMemoryConfigInput,
  PendingSignalEnqueueResult,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  RunFence,
  StorageColumn,
  TableRetentionPolicy,
  TABLE_NAMES,
} from '@mastra/core/storage';
import { schemaNamePrefix } from '../../../shared/schema-name';
import { runFlight, sendsFlightsTogether } from '../../client';
import type { TxClient, TxOptions } from '../../client';
import {
  PgDB,
  resolvePgConfig,
  generateTableSQL,
  generateIndexSQL,
  getSchemaName as dbGetSchemaName,
  getTableName as dbGetTableName,
} from '../../db';
import type { PgDomainConfig } from '../../db';
import { normalizeDefaultIndexNames } from '../../db/constraint-utils';
import { assertRunFence, DB_NOW_MS, runFencedFlight, withRunFence } from '../../db/run-fencing';
import type { Queryable } from '../../db/run-fencing';
import { toPgJson } from '../../db/sanitize-json';
import { runPrune, runBatchedDelete, resolveTargets } from '../../retention';

// Database row type that includes timezone-aware columns
type MessageRowFromDB = {
  id: string;
  content: string | any;
  role: string;
  type?: string;
  createdAt: Date | string;
  createdAtZ?: Date | string;
  threadId: string;
  resourceId: string;
};

function getSchemaName(schema?: string) {
  return schema ? `"${schema}"` : '"public"';
}

function getTableName({ indexName, schemaName }: { indexName: string; schemaName?: string }) {
  const quotedIndexName = `"${indexName}"`;
  return schemaName ? `${schemaName}.${quotedIndexName}` : quotedIndexName;
}

/**
 * Generate SQL placeholder string for IN clauses.
 * @param count - Number of placeholders to generate
 * @param startIndex - Starting index for placeholders (default: 1)
 * @returns Comma-separated placeholder string, e.g. "$1, $2, $3"
 */
function inPlaceholders(count: number, startIndex = 1): string {
  return Array.from({ length: count }, (_, i) => `$${i + startIndex}`).join(', ');
}

/**
 * Bind dates as UTC strings because node-postgres serializes Date parameters
 * for TIMESTAMP columns using the process's local timezone.
 */
function toUtcISOString(date: Date): string {
  return date.toISOString();
}

/**
 * Read a `timestamp without time zone` column written from a UTC ISO string. Postgres drops the
 * zone on input, so the stored wall time is UTC; node-postgres parses it as local time.
 */
function utcFromTimestampWithoutTimeZone(value: Date | string): Date {
  if (value instanceof Date) {
    return new Date(
      Date.UTC(
        value.getFullYear(),
        value.getMonth(),
        value.getDate(),
        value.getHours(),
        value.getMinutes(),
        value.getSeconds(),
        value.getMilliseconds(),
      ),
    );
  }
  return new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value.replace(' ', 'T')}Z`);
}

function dedupeMessagesForSave(messages: MastraDBMessage[]): MastraDBMessage[] {
  const deduped = new Map<string, MastraDBMessage>();
  for (const message of messages) {
    const existing = deduped.get(message.id);
    if (existing) {
      deduped.set(message.id, {
        ...message,
        createdAt: existing.createdAt,
      });
    } else {
      deduped.set(message.id, {
        ...message,
        createdAt: message.createdAt || new Date(),
      });
    }
  }
  return Array.from(deduped.values());
}

/** Shallow merge; keys patched to `undefined` are dropped when serialized. Non-object metadata is replaced. */
function mergeMetadata(existing: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  return { ...base, ...patch };
}
export class MemoryPG extends MemoryStorage {
  override readonly supportsPartialThreadUpdate = true;
  readonly supportsObservationalMemory = true;
  override readonly supportsAtomicWorkingMemoryMerge = true;
  override readonly supportsPendingSignals = true;
  readonly supportsObservationalMemoryHistorySearch = true;

  /**
   * Retention-eligible tables. `threads`, `messages`, and `resources` all anchor
   * on the timezone-aware `createdAtZ` mirror column (kept in sync by triggers),
   * and are indexed for fast batched deletes. Cascade order is enforced in
   * `prune()` (children before threads), not here. Observational memory has no
   * timestamp anchor and is deliberately excluded.
   *
   * Run fences anchor on `retiredAt` (epoch ms), which stays NULL until the
   * execution holding the fence settles, so a running execution's fence is
   * never pruned.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    messages: { table: TABLE_MESSAGES, column: 'createdAtZ', indexed: true },
    resources: { table: TABLE_RESOURCES, column: 'createdAtZ', indexed: true },
    threads: { table: TABLE_THREADS, column: 'createdAtZ', indexed: true },
    runFences: { table: TABLE_MEMORY_RUN_FENCES, column: 'retiredAt', indexed: true, anchorType: 'epoch-ms' },
  };

  #db: PgDB;
  #schema: string;
  #skipDefaultIndexes?: boolean;
  #indexes?: CreateIndexOptions[];

  /** Tables managed by this domain */
  static readonly MANAGED_TABLES = [TABLE_THREADS, TABLE_MESSAGES, TABLE_RESOURCES, OM_TABLE] as const;

  constructor(config: PgDomainConfig) {
    super();
    const { client, readClient, schemaName, skipDefaultIndexes, indexes } = resolvePgConfig(config);
    this.#db = new PgDB({ client, readClient, schemaName, skipDefaultIndexes });
    this.#schema = schemaName || 'public';
    this.#skipDefaultIndexes = skipDefaultIndexes;
    // Filter indexes to only those for tables managed by this domain
    this.#indexes = indexes?.filter(idx => (MemoryPG.MANAGED_TABLES as readonly string[]).includes(idx.table));
  }

  async init(): Promise<void> {
    await this.#db.createTable({ tableName: TABLE_THREADS, schema: TABLE_SCHEMAS[TABLE_THREADS] });
    await this.#db.createTable({ tableName: TABLE_MESSAGES, schema: TABLE_SCHEMAS[TABLE_MESSAGES] });
    await this.#db.createTable({ tableName: TABLE_RESOURCES, schema: TABLE_SCHEMAS[TABLE_RESOURCES] });

    // Reuse the module-level `_omTableSchema` (static import). Don't switch
    // this to `await import('@mastra/core/storage')`: that used to deadlock
    // `mastra build` output, because bundlers rewrite the dynamic import to
    // point at the entry chunk that statically depends on this file, so the
    // cycle never resolves when storage initializes during module
    // evaluation (#18298).
    const omSchema = _omTableSchema?.[OM_TABLE];

    if (omSchema) {
      await this.#db.createTable({
        tableName: OM_TABLE as any,
        schema: omSchema,
      });
      // Add new OM columns for backwards compatibility with existing databases
      await this.#db.alterTable({
        tableName: OM_TABLE as any,
        schema: omSchema,
        ifNotExists: OM_MIGRATION_COLUMNS,
      });
    }
    await this.#db.alterTable({
      tableName: TABLE_MESSAGES,
      schema: TABLE_SCHEMAS[TABLE_MESSAGES],
      ifNotExists: ['resourceId'],
    });
    await this.#db.alterTable({
      tableName: TABLE_THREADS,
      schema: SIGNAL_THREAD_COLUMNS,
      ifNotExists: Object.keys(SIGNAL_THREAD_COLUMNS),
    });
    if (omSchema) {
      // Create index on lookupKey for efficient OM queries
      const omTableName = getTableName({
        indexName: OM_TABLE,
        schemaName: getSchemaName(this.#schema),
      });
      await this.#db.createIndexFromStatement(
        'idx_om_lookup_key',
        `CREATE INDEX IF NOT EXISTS idx_om_lookup_key ON ${omTableName} ("lookupKey")`,
      );
      await this.#backfillSupersededBy(omTableName);
    }
    await this.#db.createTable({
      tableName: TABLE_MEMORY_RUN_FENCES as TABLE_NAMES,
      schema: RUN_FENCING_TABLE_SCHEMAS[TABLE_MEMORY_RUN_FENCES],
    });
    await this.createDefaultIndexes();
    await this.createCustomIndexes();
  }

  /**
   * Lazily ensures a btree index exists on each configured policy's retention
   * anchor column so age-based `prune()` deletes stay fast on large tables.
   * Called from the prune path (not init) so only deployments that configure
   * retention pay the index's write/disk overhead. Best-effort: failures are
   * logged and pruning proceeds (correct, just slower).
   * Created even with `skipDefaultIndexes` — retention is an explicit opt-in,
   * so its supporting index is not part of the default index set.
   */
  private async ensureRetentionIndexes(policies: Record<string, TableRetentionPolicy>): Promise<void> {
    const prefix = this.#schema && this.#schema !== 'public' ? `${schemaNamePrefix(this.#schema)}_` : '';
    for (const [key, entry] of Object.entries(MemoryPG.retentionTables)) {
      if (!entry.indexed || !policies[key]) continue;
      try {
        await this.#db.ensureIndex({
          indexName: `${prefix}mastra_${key}_retention_idx`,
          tableName: entry.table as TABLE_NAMES,
          column: entry.column,
        });
      } catch (error) {
        this.logger?.warn?.(`Failed to create retention index for ${entry.table}:`, error);
      }
    }
  }

  /**
   * Returns default index definitions for the memory domain tables.
   * @param schemaPrefix - Prefix for index names (e.g. "my_schema_" or "")
   */
  static getDefaultIndexDefs(schemaPrefix: string): CreateIndexOptions[] {
    return normalizeDefaultIndexNames([
      {
        name: `${schemaPrefix}mastra_threads_resourceid_createdat_idx`,
        table: TABLE_THREADS,
        columns: ['resourceId', 'createdAt DESC'],
      },
      // listThreads filters and counts by metadata containment (@>); without this every call scans the table.
      {
        name: `${schemaPrefix}mastra_threads_metadata_gin_idx`,
        table: TABLE_THREADS,
        columns: ['metadata'],
        method: 'gin',
        opclass: 'jsonb_path_ops',
      },
      {
        name: `${schemaPrefix}mastra_messages_thread_id_createdat_idx`,
        table: TABLE_MESSAGES,
        columns: ['thread_id', 'createdAt DESC'],
      },
    ]);
  }

  /**
   * Returns all DDL statements for this domain: tables (threads, messages, resources, OM), indexes.
   * Used by exportSchemas to produce a complete, reproducible schema export.
   */
  static getExportDDL(schemaName?: string): string[] {
    const statements: string[] = [];
    const parsedSchema = schemaName ? schemaNamePrefix(schemaName) : '';
    const schemaPrefix = parsedSchema && parsedSchema !== 'public' ? `${parsedSchema}_` : '';
    const quotedSchemaName = dbGetSchemaName(schemaName);

    // Tables: threads, messages, resources
    for (const tableName of [TABLE_THREADS, TABLE_MESSAGES, TABLE_RESOURCES] as const) {
      statements.push(
        generateTableSQL({
          tableName,
          schema: TABLE_SCHEMAS[tableName],
          schemaName,
          includeAllConstraints: true,
        }),
      );
    }
    for (const [tableName, columns] of [[TABLE_THREADS, SIGNAL_THREAD_COLUMNS]] as const) {
      const fullTableName = dbGetTableName({ indexName: tableName, schemaName: quotedSchemaName });
      for (const column of Object.keys(columns)) {
        statements.push(`ALTER TABLE ${fullTableName} ADD COLUMN IF NOT EXISTS "${column}" TEXT;`);
      }
    }

    // Observational memory table (if schema available in this version of core)
    const omSchema = _omTableSchema?.[OM_TABLE];
    if (omSchema) {
      statements.push(
        generateTableSQL({
          tableName: OM_TABLE as any,
          schema: omSchema,
          schemaName,
          includeAllConstraints: true,
        }),
      );
      // idx_om_lookup_key index
      const fullOmTableName = dbGetTableName({ indexName: OM_TABLE, schemaName: quotedSchemaName });
      const idxPrefix = schemaPrefix ? schemaPrefix : '';
      statements.push(
        `CREATE INDEX IF NOT EXISTS "${idxPrefix}idx_om_lookup_key" ON ${fullOmTableName} ("lookupKey");`,
      );
    }

    // Default indexes
    for (const idx of MemoryPG.getDefaultIndexDefs(schemaPrefix)) {
      statements.push(generateIndexSQL(idx, schemaName));
    }

    statements.push(
      generateTableSQL({
        tableName: TABLE_MEMORY_RUN_FENCES as TABLE_NAMES,
        schema: RUN_FENCING_TABLE_SCHEMAS[TABLE_MEMORY_RUN_FENCES],
        schemaName,
        includeAllConstraints: true,
      }),
    );

    return statements;
  }

  /**
   * Returns default index definitions for this instance's schema.
   */
  getDefaultIndexDefinitions(): CreateIndexOptions[] {
    const schemaPrefix = this.#schema !== 'public' ? `${schemaNamePrefix(this.#schema)}_` : '';
    return MemoryPG.getDefaultIndexDefs(schemaPrefix);
  }

  /**
   * Creates default indexes for optimal query performance.
   */
  async createDefaultIndexes(): Promise<void> {
    if (this.#skipDefaultIndexes) {
      return;
    }

    for (const indexDef of this.getDefaultIndexDefinitions()) {
      try {
        await this.#db.createIndex(indexDef);
      } catch (error) {
        // Log but continue - indexes are performance optimizations
        this.logger?.warn?.(`Failed to create index ${indexDef.name}:`, error);
      }
    }
  }

  /**
   * Creates custom user-defined indexes for this domain's tables.
   */
  async createCustomIndexes(): Promise<void> {
    if (!this.#indexes || this.#indexes.length === 0) {
      return;
    }

    for (const indexDef of this.#indexes) {
      try {
        await this.#db.createIndex(indexDef);
      } catch (error) {
        // Log but continue - indexes are performance optimizations
        this.logger?.warn?.(`Failed to create custom index ${indexDef.name}:`, error);
      }
    }
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.clearTable({ tableName: TABLE_MESSAGES });
    await this.#db.clearTable({ tableName: TABLE_THREADS });
    await this.#db.clearTable({ tableName: TABLE_RESOURCES });
    await this.#db.clearTable({ tableName: TABLE_MEMORY_RUN_FENCES as TABLE_NAMES });
  }

  // Fence reads and writes always go to the primary client: a replica's stale
  // view of a fence would let a superseded write through.

  supportsRunFencing(): boolean {
    return true;
  }

  #runFencesTable(): string {
    return getTableName({ indexName: TABLE_MEMORY_RUN_FENCES, schemaName: getSchemaName(this.#schema) });
  }

  /** Runs `write` behind the run's fence check when it carries a fence. */
  #fenced<T>(fence: RunFence | undefined, operation: string, write: (q: Queryable) => Promise<T>): Promise<T> {
    return withRunFence(this.#db.client, this.#runFencesTable(), resolveRunFence(this, fence), operation, write);
  }

  /**
   * As {@link #fenced}, for a write of one statement: `send` must return the promise of the one
   * statement it issues on `q`. With a fence, `BEGIN` may travel with the check, and `COMMIT` with
   * the write.
   */
  #fencedStatement<T>(fence: RunFence | undefined, operation: string, send: (q: Queryable) => Promise<T>): Promise<T> {
    const resolved = resolveRunFence(this, fence);
    if (!resolved) return send(this.#db.client);
    return this.#db.client.tx(async t => {
      await assertRunFence(t, this.#runFencesTable(), resolved, operation);
      const [written] = await runFlight(t, () => [send(t)] as const, { commit: true });
      return written;
    }, READ_ONLY_UNTIL_BEGIN);
  }

  async raiseRunFence(fence: RunFence): Promise<boolean> {
    try {
      return await this.#raiseFence(this.#db.client, fence);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'RAISE_RUN_FENCE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runId: fence.runId },
        },
        error,
      );
    }
  }

  async #raiseFence(q: Queryable, fence: RunFence): Promise<boolean> {
    // One statement: inserts the first fence, raises an older one, and
    // re-affirms an identical one; any other existing fence is left alone
    // and no row comes back. Every write un-retires the fence.
    const current = await q.oneOrNone(
      `INSERT INTO ${this.#runFencesTable()} AS f ("runId", generation, "ownerId")
       VALUES ($1, $2, $3)
       ON CONFLICT ("runId") DO UPDATE
         SET generation = EXCLUDED.generation, "ownerId" = EXCLUDED."ownerId", "retiredAt" = NULL
       WHERE f.generation < EXCLUDED.generation
          OR (f.generation = EXCLUDED.generation AND f."ownerId" = EXCLUDED."ownerId")
       RETURNING "runId"`,
      [fence.runId, fence.generation, fence.ownerId],
    );
    return current !== null;
  }

  async retireRunFence(fence: RunFence): Promise<boolean> {
    try {
      const retired = await this.#db.client.oneOrNone(
        `UPDATE ${this.#runFencesTable()}
         SET "retiredAt" = ${DB_NOW_MS}
         WHERE "runId" = $1 AND generation = $2 AND "ownerId" = $3
         RETURNING "runId"`,
        [fence.runId, fence.generation, fence.ownerId],
      );
      return retired !== null;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'RETIRE_RUN_FENCE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runId: fence.runId },
        },
        error,
      );
    }
  }

  /**
   * Deletes rows older than the configured `maxAge` per table, in bounded,
   * batched, cancellable chunks. Tables are pruned children-first (messages and
   * resources before threads) since PostgreSQL has no FK cascade in this schema.
   * Unset tables are kept forever.
   *
   * When a `messages` policy is set, semantic-recall embeddings for pruned
   * messages are also swept from same-schema `memory_messages*` vector tables
   * (best-effort, mirroring `deleteThread`). Embeddings held in an external
   * vector store are out of reach and must be pruned by the operator.
   */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    await this.ensureRetentionIndexes(policies);
    const targets = resolveTargets({
      policies,
      descriptor: MemoryPG.retentionTables,
      order: ['messages', 'resources', 'threads', 'runFences'],
    });
    const results = await runPrune({ db: this.#db, domain: 'memory', targets, options });
    if (policies['messages']) {
      await this.pruneOrphanedVectorRows(policies['messages'], options);
    }
    return results;
  }

  /**
   * Best-effort sweep of semantic-recall vector rows whose source message no
   * longer exists (e.g. it was just pruned), so recall doesn't keep returning
   * embeddings that resolve to nothing. Only same-schema default vector tables
   * (`memory_messages*`) are covered — the same set `deleteThread` cleans up.
   * Failures are logged, never thrown: vector cleanup must not fail the prune.
   */
  private async pruneOrphanedVectorRows(policy: TableRetentionPolicy, options?: PruneOptions): Promise<void> {
    try {
      const schemaName = this.#schema || 'public';
      const vectorTables = await this.#db.client.manyOrNone<{ tablename: string }>(
        `
        SELECT tablename
        FROM pg_tables
        WHERE schemaname = $1
        AND (tablename = 'memory_messages' OR tablename LIKE 'memory_messages_%')
      `,
        [schemaName],
      );

      const messagesTable = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
      for (const { tablename } of vectorTables) {
        const vectorTableName = getTableName({ indexName: tablename, schemaName: getSchemaName(this.#schema) });
        await runBatchedDelete({
          deleteBatch: async limit => {
            const result = await this.#db.client.query(
              `
              DELETE FROM ${vectorTableName}
              WHERE ctid IN (
                SELECT v.ctid FROM ${vectorTableName} v
                WHERE v.metadata->>'message_id' IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM ${messagesTable} m WHERE m.id = v.metadata->>'message_id')
                LIMIT $1
              )
            `,
              [limit],
            );
            return result.rowCount ?? 0;
          },
          batchSize: policy.batchSize ?? 1000,
          options,
        });
      }
    } catch (error) {
      this.logger?.warn?.('Failed to sweep orphaned semantic-recall vector rows after prune:', error);
    }
  }

  /**
   * Normalizes message row from database by applying createdAtZ fallback
   */
  private normalizeMessageRow(row: MessageRowFromDB): Omit<MessageRowFromDB, 'createdAtZ'> {
    return {
      id: row.id,
      content: row.content,
      role: row.role,
      type: row.type,
      createdAt: row.createdAtZ || row.createdAt,
      threadId: row.threadId,
      resourceId: row.resourceId,
    };
  }

  async getThreadById({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId?: string;
  }): Promise<StorageThreadType | null> {
    return this.#getThreadById(this.#db.readClient, { threadId, resourceId });
  }

  /**
   * Thread lookup against an explicit client. Mutation paths pass the writer so
   * a lagging read replica cannot produce false not-found or stale metadata.
   */
  async #getThreadById(
    client: Queryable,
    { threadId, resourceId }: { threadId: string; resourceId?: string },
  ): Promise<StorageThreadType | null> {
    try {
      const tableName = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });

      let query = `SELECT * FROM ${tableName} WHERE id = $1`;
      let params: any[] = [threadId];

      if (resourceId !== undefined) {
        query += ` AND "resourceId" = $2`;
        params.push(resourceId);
      }

      const thread = await client.oneOrNone<StorageThreadType & { createdAtZ: Date; updatedAtZ: Date }>(query, params);

      if (!thread) {
        return null;
      }

      return {
        id: thread.id,
        resourceId: thread.resourceId,
        title: thread.title,
        metadata: typeof thread.metadata === 'string' ? JSON.parse(thread.metadata) : thread.metadata,
        createdAt: thread.createdAtZ || thread.createdAt,
        updatedAt: thread.updatedAtZ || thread.updatedAt,
      };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'GET_THREAD_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            threadId,
          },
        },
        error,
      );
    }
  }

  /**
   * Atomically reassign a thread and all of its messages to a different resource.
   *
   * Runs inside a single transaction and takes a `SELECT ... FOR UPDATE` row lock on the
   * thread, so overlapping transfers of the same thread serialize and can never interleave
   * the thread update with the message update. Either both the thread and every message move
   * to the new resource, or neither does — there is no split-ownership window. The thread's
   * `createdAt` is preserved. Callers are responsible for authorizing the reassignment.
   */
  async updateThreadResourceId({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId: string;
  }): Promise<StorageThreadType> {
    const threadsTable = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
    const messagesTable = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });

    try {
      return await this.#db.client.tx(async t => {
        // Lock the thread row for the duration of the transaction. Concurrent transfers of the
        // same thread block here until this transaction commits, so they cannot interleave.
        const thread = await t.oneOrNone<StorageThreadType & { createdAtZ: Date; updatedAtZ: Date }>(
          `SELECT * FROM ${threadsTable} WHERE id = $1 FOR UPDATE`,
          [threadId],
        );

        if (!thread) {
          throw new Error(`Thread "${threadId}" not found`);
        }

        const normalized: StorageThreadType = {
          id: thread.id,
          resourceId: thread.resourceId,
          title: thread.title,
          metadata: typeof thread.metadata === 'string' ? JSON.parse(thread.metadata) : thread.metadata,
          createdAt: thread.createdAtZ || thread.createdAt,
          updatedAt: thread.updatedAtZ || thread.updatedAt,
        };

        if (thread.resourceId === resourceId) {
          return normalized;
        }

        await t.none(
          `UPDATE ${threadsTable} SET "resourceId" = $1, "updatedAt" = NOW(), "updatedAtZ" = NOW() WHERE id = $2`,
          [resourceId, threadId],
        );
        // In lock order: a save can be moving these rows to another thread without holding this one.
        // The outer thread_id test lets the join use the thread index instead of scanning the table.
        await t.none(
          `WITH locked AS (
             SELECT id FROM ${messagesTable} WHERE thread_id = $2 ORDER BY ${MESSAGE_LOCK_ORDER} FOR UPDATE
           )
           UPDATE ${messagesTable} m SET "resourceId" = $1 FROM locked WHERE m.id = locked.id AND m.thread_id = $2`,
          [resourceId, threadId],
        );

        return { ...normalized, resourceId, updatedAt: new Date() };
      }, READ_COMMITTED);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'UPDATE_THREAD_RESOURCE_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId, resourceId },
        },
        error,
      );
    }
  }

  public async listThreads(args: StorageListThreadsInput): Promise<StorageListThreadsOutput> {
    const { page = 0, perPage: perPageInput, orderBy, filter } = args;

    try {
      // Validate pagination input before normalization
      // This ensures page === 0 when perPageInput === false
      this.validatePaginationInput(page, perPageInput ?? 100);
    } catch (error) {
      throw new MastraError({
        id: createStorageErrorId('PG', 'LIST_THREADS', 'INVALID_PAGE'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: error instanceof Error ? error.message : 'Invalid pagination parameters',
        details: { page, ...(perPageInput !== undefined && { perPage: perPageInput }) },
      });
    }

    const perPage = normalizePerPage(perPageInput, 100);

    // Validate metadata keys to prevent SQL injection
    try {
      this.validateMetadataKeys(filter?.metadata);
    } catch (error) {
      throw new MastraError({
        id: createStorageErrorId('PG', 'LIST_THREADS', 'INVALID_METADATA_KEY'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: error instanceof Error ? error.message : 'Invalid metadata key',
        details: { metadataKeys: filter?.metadata ? Object.keys(filter.metadata).join(', ') : '' },
      });
    }

    const { field, direction } = this.parseOrderBy(orderBy);
    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);

    try {
      const tableName = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
      const whereClauses: string[] = [];
      const queryParams: any[] = [];
      let paramIndex = 1;

      // Add resourceId filter if provided
      if (filter?.resourceId) {
        whereClauses.push(`"resourceId" = $${paramIndex}`);
        queryParams.push(filter.resourceId);
        paramIndex++;
      }

      // Add metadata filters if provided (AND logic)
      // Uses JSONB containment (@>) to avoid SQL injection and correctly match all value types including null
      // metadata column is TEXT type storing JSON, so we need to cast to jsonb first
      if (filter?.metadata && Object.keys(filter.metadata).length > 0) {
        for (const [key, value] of Object.entries(filter.metadata)) {
          // Use JSONB containment operator - no key interpolation needed
          whereClauses.push(`metadata::jsonb @> $${paramIndex}::jsonb`);
          // Build a small JSON object for each key-value pair
          queryParams.push(toPgJson({ [key]: value }));
          paramIndex++;
        }
      }

      const whereClause = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
      const baseQuery = `FROM ${tableName} ${whereClause}`;

      const countQuery = `SELECT COUNT(*) ${baseQuery}`;
      const countResult = await this.#db.readClient.one(countQuery, queryParams);
      const total = parseInt(countResult.count, 10);

      if (total === 0) {
        return {
          threads: [],
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      const limitValue = perPageInput === false ? total : perPage;
      // Select both standard and timezone-aware columns (*Z) for proper UTC timestamp handling
      const dataQuery = `SELECT id, "resourceId", title, metadata, "createdAt", "createdAtZ", "updatedAt", "updatedAtZ" ${baseQuery} ORDER BY COALESCE("${field}Z", "${field}") ${direction}, "id" ${direction} LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`;
      const rows = await this.#db.readClient.manyOrNone<StorageThreadType & { createdAtZ: Date; updatedAtZ: Date }>(
        dataQuery,
        [...queryParams, limitValue, offset],
      );

      const threads = (rows || []).map(thread => ({
        id: thread.id,
        resourceId: thread.resourceId,
        title: thread.title,
        metadata: typeof thread.metadata === 'string' ? JSON.parse(thread.metadata) : thread.metadata,
        // Use timezone-aware columns (*Z) for correct UTC timestamps, with fallback for legacy data
        createdAt: thread.createdAtZ || thread.createdAt,
        updatedAt: thread.updatedAtZ || thread.updatedAt,
      }));

      return {
        threads,
        total,
        page,
        perPage: perPageForResponse,
        hasMore: perPageInput === false ? false : offset + perPage < total,
      };
    } catch (error) {
      // Re-throw USER errors (validation errors) directly so callers get proper 400 responses
      if (error instanceof MastraError && error.category === ErrorCategory.USER) {
        throw error;
      }
      const mastraError = new MastraError(
        {
          id: createStorageErrorId('PG', 'LIST_THREADS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            ...(filter?.resourceId && { resourceId: filter.resourceId }),
            hasMetadataFilter: !!filter?.metadata,
            page,
          },
        },
        error,
      );
      this.logger?.error?.(mastraError.toString());
      this.logger?.trackException(mastraError);
      throw mastraError;
    }
  }

  async saveThread({ thread, fence }: { thread: StorageThreadType; fence?: RunFence }): Promise<StorageThreadType> {
    assertNotQueueThreadId(thread.id, 'saveThread');
    try {
      const tableName = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
      const createdAt = toUtcISOString(thread.createdAt);
      const updatedAt = toUtcISOString(thread.updatedAt);
      const metadataJson = thread.metadata ? toPgJson(thread.metadata) : null;
      // A re-save keeps the stored owner and createdAt. The WHERE clause skips the update when
      // the id belongs to another resource, so no row comes back and we refuse the save instead
      // of splitting ownership between the thread and its messages.
      const saved = await this.#fencedStatement(fence, 'saveThread', q =>
        q.oneOrNone<StorageThreadType & { createdAtZ: Date; updatedAtZ: Date }>(
          `INSERT INTO ${tableName} AS t (
          id,
          "resourceId",
          title,
          metadata,
          "createdAt",
          "createdAtZ",
          "updatedAt",
          "updatedAtZ"
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (id) DO UPDATE SET
          title = EXCLUDED.title,
          metadata = EXCLUDED.metadata,
          "updatedAt" = EXCLUDED."updatedAt",
          "updatedAtZ" = EXCLUDED."updatedAtZ"
        WHERE t."resourceId" = EXCLUDED."resourceId"
        RETURNING *`,
          [thread.id, thread.resourceId, thread.title, metadataJson, createdAt, createdAt, updatedAt, updatedAt],
        ),
      );

      if (!saved) {
        throw new MastraError({
          id: createStorageErrorId('PG', 'SAVE_THREAD', 'RESOURCE_ID_MISMATCH'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          text: `Thread ${thread.id} already exists and belongs to a different resource. Use updateThreadResourceId to move a thread and its messages to another resource.`,
          details: { threadId: thread.id, resourceId: thread.resourceId },
        });
      }

      return {
        id: saved.id,
        resourceId: saved.resourceId,
        title: saved.title,
        metadata:
          saved.metadata == null
            ? undefined
            : typeof saved.metadata === 'string'
              ? JSON.parse(saved.metadata)
              : saved.metadata,
        createdAt: saved.createdAtZ || saved.createdAt,
        updatedAt: saved.updatedAtZ || saved.updatedAt,
      };
    } catch (error) {
      if (error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'SAVE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            threadId: thread.id,
          },
        },
        error,
      );
    }
  }

  #toThread(row: StorageThreadType & { createdAtZ?: Date; updatedAtZ?: Date }): StorageThreadType {
    return {
      id: row.id,
      resourceId: row.resourceId,
      title: row.title,
      metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata,
      createdAt: row.createdAtZ || row.createdAt,
      updatedAt: row.updatedAtZ || row.updatedAt,
    };
  }

  async #lockThread(
    t: Queryable,
    tableName: string,
    { id, resourceId }: { id: string; resourceId?: string },
  ): Promise<StorageThreadType | null> {
    const params: unknown[] = [id];
    let query = `SELECT * FROM ${tableName} WHERE id = $1`;
    if (resourceId !== undefined) {
      query += ` AND "resourceId" = $2`;
      params.push(resourceId);
    }
    const row = await t.oneOrNone<StorageThreadType & { createdAtZ: Date; updatedAtZ: Date }>(
      `${query} FOR UPDATE`,
      params,
    );
    return row ? this.#toThread(row) : null;
  }

  /**
   * Locks thread rows before any of their message rows, as every writer of a thread's messages
   * does, so two writers of one thread run one after the other instead of waiting on each other's
   * message rows. Returns the ids of the threads that exist and are now locked.
   */
  async #lockThreads(t: Queryable, threadIds: string[]): Promise<Set<string>> {
    if (threadIds.length === 0) return new Set();
    const threadsTable = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
    const ids = [...new Set(threadIds)];
    // Rows are locked in the order the plan returns them; ORDER BY keeps two writes that span the
    // same threads (two multi-thread saves) in one order whatever plan each gets.
    const rows = await t.manyOrNone<{ id: string }>(
      `SELECT id FROM ${threadsTable} WHERE id = ANY($1::text[]) ORDER BY id COLLATE "C" FOR NO KEY UPDATE`,
      [ids],
    );
    return new Set(rows.map(row => row.id));
  }

  /**
   * Writes `title` (when given) and the full `metadata` value (when given).
   * Callers that merge metadata must hold the row lock from `#lockThread`.
   */
  async #writeThread(
    q: Queryable,
    tableName: string,
    thread: { id: string; title?: string; metadata?: Record<string, unknown> },
  ): Promise<StorageThreadType | null> {
    const row = await this.#sendThreadWrite(q, tableName, thread);
    return row ? this.#toThread(row) : null;
  }

  /** The statement of {@link #writeThread}, as the promise of that one statement, for a commit flight. */
  #sendThreadWrite(
    q: Queryable,
    tableName: string,
    { id, title, metadata }: { id: string; title?: string; metadata?: Record<string, unknown> },
  ): Promise<(StorageThreadType & { createdAtZ: Date; updatedAtZ: Date }) | null> {
    const nowStr = toUtcISOString(new Date());
    const params: unknown[] = [title ?? null, nowStr, nowStr, id];
    // Leave the column out when no metadata is given, so a title-only update
    // never touches the stored value.
    let metadataSet = '';
    if (metadata !== undefined) {
      params.push(toPgJson(metadata));
      metadataSet = 'metadata = $5,';
    }
    // By primary key, so `oneOrNone` never rejects on the row count.
    return q.oneOrNone<StorageThreadType & { createdAtZ: Date; updatedAtZ: Date }>(
      `UPDATE ${tableName}
       SET
         title = COALESCE($1, title),
         ${metadataSet}
         "updatedAt" = $2,
         "updatedAtZ" = $3
       WHERE id = $4
       RETURNING *`,
      params,
    );
  }

  /**
   * Cross-process atomic metadata read-modify-write: the thread row stays locked
   * (`SELECT ... FOR UPDATE`) from the read through the write, so concurrent
   * writers from any process serialize instead of overwriting each other.
   */
  override async updateThreadMetadata({
    id,
    resourceId,
    update,
    fence: explicitFence,
  }: {
    id: string;
    resourceId?: string;
    update: (thread: StorageThreadType) => Record<string, unknown> | undefined;
    fence?: RunFence;
  }): Promise<StorageThreadType | null> {
    const fence = resolveRunFence(this, explicitFence);
    const threadsTable = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
    try {
      return await this.#db.client.tx(async t => {
        const [thread] = await runFencedFlight(
          t,
          this.#runFencesTable(),
          fence,
          'updateThreadMetadata',
          () => [this.#lockThread(t, threadsTable, { id, resourceId })] as const,
        );
        if (!thread) return null;

        const metadata = update(thread);
        if (!metadata) return thread;

        const merged = { id, metadata: mergeMetadata(thread.metadata, metadata) };
        const [row] = await runFlight(t, () => [this.#sendThreadWrite(t, threadsTable, merged)] as const, {
          commit: true,
        });
        return row ? this.#toThread(row) : null;
      }, READ_ONLY_UNTIL_BEGIN);
    } catch (error) {
      if (error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'UPDATE_THREAD_METADATA', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: id },
        },
        error,
      );
    }
  }

  async updateThread({
    id,
    title,
    metadata,
    fence: explicitFence,
  }: {
    id: string;
    title?: string;
    metadata?: Record<string, unknown>;
    fence?: RunFence;
  }): Promise<StorageThreadType> {
    const threadTableName = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
    const notFound = () =>
      new MastraError({
        id: createStorageErrorId('PG', 'UPDATE_THREAD', 'FAILED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: `Thread ${id} not found`,
        details: {
          threadId: id,
          title: title ?? null,
        },
      });
    try {
      if (metadata === undefined) {
        return await this.#fenced(explicitFence, 'updateThread', async q => {
          const thread = await this.#writeThread(q, threadTableName, { id, title });
          if (!thread) throw notFound();
          return thread;
        });
      }

      // Merging metadata is a read-modify-write, so hold the row lock for the
      // whole merge; otherwise writers in other processes drop each other's keys.
      const fence = resolveRunFence(this, explicitFence);
      return await this.#db.client.tx(async t => {
        if (fence) await assertRunFence(t, this.#runFencesTable(), fence, 'updateThread');
        const existing = await this.#lockThread(t, threadTableName, { id });
        if (!existing) throw notFound();
        const thread = await this.#writeThread(t, threadTableName, {
          id,
          title,
          metadata: mergeMetadata(existing.metadata, metadata),
        });
        if (!thread) throw notFound();
        return thread;
      });
    } catch (error) {
      if (error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'UPDATE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            threadId: id,
            title: title ?? null,
          },
        },
        error,
      );
    }
  }

  async deleteThread({ threadId }: { threadId: string }): Promise<void> {
    // No thread has a reserved id; deleting by it would remove another thread's queued signals
    // without that thread's lock.
    if (isQueueThreadId(threadId)) return;
    try {
      const tableName = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
      const threadTableName = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
      await this.#db.client.tx(async t => {
        // The thread row first, then its messages and pending signals in lock order, as every other
        // writer takes them. The outer thread_id test lets the join use the thread index instead of
        // scanning the table.
        await t.none(`SELECT 1 FROM ${threadTableName} WHERE id = $1 FOR UPDATE`, [threadId]);
        await t.none(
          `WITH locked AS (
             SELECT id FROM ${tableName} WHERE thread_id = ANY($1::text[]) ORDER BY ${MESSAGE_LOCK_ORDER} FOR UPDATE
           )
           DELETE FROM ${tableName} m USING locked WHERE m.id = locked.id AND m.thread_id = ANY($1::text[])`,
          [[threadId, pendingQueueThreadId(threadId), takenQueueThreadId(threadId), queuedQueueThreadId(threadId)]],
        );

        const schemaName = this.#schema || 'public';
        const vectorTables = await t.manyOrNone<{ tablename: string }>(
          `
          SELECT tablename
          FROM pg_tables
          WHERE schemaname = $1
          AND (tablename = 'memory_messages' OR tablename LIKE 'memory_messages_%')
        `,
          [schemaName],
        );

        for (const { tablename } of vectorTables) {
          const vectorTableName = getTableName({ indexName: tablename, schemaName: getSchemaName(this.#schema) });
          await t.none(`DELETE FROM ${vectorTableName} WHERE metadata->>'thread_id' = $1`, [threadId]);
        }

        await t.none(`DELETE FROM ${threadTableName} WHERE id = $1`, [threadId]);
      }, READ_COMMITTED);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'DELETE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            threadId,
          },
        },
        error,
      );
    }
  }

  /**
   * Fetches messages around target messages using cursor-based pagination.
   *
   * This replaces the previous ROW_NUMBER() approach which caused severe performance
   * issues on large tables (see GitHub issue #11150). The old approach required
   * scanning and sorting ALL messages in a thread to assign row numbers.
   *
   * The current approach uses two phases for optimal performance:
   * 1. Batch-fetch all target messages' metadata (thread_id, createdAt) in one query
   * 2. Build cursor subqueries using "createdAt" directly (not COALESCE) so that
   *    the existing (thread_id, createdAt DESC) index can be used for index scans
   *    instead of sequential scans. This fixes GitHub issue #11702 where semantic
   *    recall latency scaled linearly with message count (~30s for 7.4k messages).
   */
  private _sortMessages(messages: MastraDBMessage[], field: string, direction: string): MastraDBMessage[] {
    return messages.sort((a, b) => {
      const aValue = field === 'createdAt' ? new Date(a.createdAt).getTime() : (a as any)[field];
      const bValue = field === 'createdAt' ? new Date(b.createdAt).getTime() : (b as any)[field];

      const idOrder = direction === 'ASC' ? a.id.localeCompare(b.id) : b.id.localeCompare(a.id);

      if (aValue == null && bValue == null) return idOrder;
      if (aValue == null) return 1;
      if (bValue == null) return -1;

      if (aValue === bValue) {
        return idOrder;
      }

      if (typeof aValue === 'number' && typeof bValue === 'number') {
        return direction === 'ASC' ? aValue - bValue : bValue - aValue;
      }
      return direction === 'ASC'
        ? String(aValue).localeCompare(String(bValue))
        : String(bValue).localeCompare(String(aValue));
    });
  }

  /**
   * Fetches included messages by ID, discovering their thread automatically.
   * This handles cross-thread includes where the include item doesn't specify a threadId.
   * When a resourceId is given, both the target lookup and the surrounding window stay
   * inside that resource, so an include never leaks another resource's messages.
   */
  private async _getIncludedMessages({
    include,
    resourceId,
  }: {
    include: StorageListMessagesInput['include'];
    resourceId?: string;
  }) {
    if (!include || include.length === 0) return null;

    const tableName = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
    const selectColumns = `id, content, role, type, "createdAt", "createdAtZ", thread_id AS "threadId", "resourceId"`;

    const targetIds = include.map(inc => inc.id).filter(Boolean);
    if (targetIds.length === 0) return null;

    // No include asks for surrounding messages: read the named rows by id in one query. (#33098)
    if (include.every(inc => !inc.withPreviousMessages && !inc.withNextMessages)) {
      const rows = await this.#db.readClient.manyOrNone(
        `SELECT ${selectColumns} FROM ${tableName} WHERE id = ANY($1::text[])${resourceId ? ` AND "resourceId" = $2` : ''} ORDER BY "createdAt" ASC, id ASC`,
        resourceId ? [targetIds, resourceId] : [targetIds],
      );
      return rows.length === 0 ? null : rows;
    }

    // Phase 1: Batch-fetch metadata for all target messages in a single query.
    // This eliminates the correlated subselects that previously ran per-subquery.
    const idPlaceholders = targetIds.map((_, i) => '$' + (i + 1)).join(', ');
    const targetResourceCondition = resourceId ? ` AND "resourceId" = $${targetIds.length + 1}` : '';
    // Found by message id, so without a resource a queued row named here is returned as stored.
    const targetRows = await this.#db.readClient.manyOrNone<{
      id: string;
      thread_id: string;
      createdAt: Date | string;
    }>(
      `SELECT id, thread_id, "createdAt" FROM ${tableName} WHERE id IN (${idPlaceholders})${targetResourceCondition}`,
      resourceId ? [...targetIds, resourceId] : targetIds,
    );

    if (targetRows.length === 0) return null;

    const targetMap = new Map(targetRows.map(r => [r.id, { threadId: r.thread_id, createdAt: r.createdAt }]));

    // Phase 2: Build cursor subqueries using materialized constants from Phase 1.
    // Uses "createdAt" directly instead of COALESCE("createdAtZ", "createdAt") so
    // the (thread_id, createdAt DESC) composite index covers the query.
    // createdAt and createdAtZ always store the same instant (createdAtZ is a TIMESTAMPTZ
    // copy for timezone-correctness), so using createdAt for ordering is safe.
    const unionQueries: string[] = [];
    const params: any[] = [];
    // resourceId is the same for every subquery, so bind it once as $1 and reference
    // that placeholder from each subquery instead of re-binding it per include item.
    let resourceCondition = '';
    if (resourceId) {
      params.push(resourceId);
      resourceCondition = ` AND m."resourceId" = $1`;
    }
    let paramIdx = params.length + 1;

    for (const inc of include) {
      const { id, withPreviousMessages = 0, withNextMessages = 0 } = inc;
      const target = targetMap.get(id);
      if (!target) continue;

      // Fetch the target message itself plus previous messages.
      // Uses createdAt <= target's createdAt, ordered DESC, limited to withPreviousMessages + 1
      const p1 = '$' + paramIdx;
      const p2 = '$' + (paramIdx + 1);
      const p3 = '$' + (paramIdx + 2);
      unionQueries.push(`(
        SELECT ${selectColumns}
        FROM ${tableName} m
        WHERE m.thread_id = ${p1}
          AND m."createdAt" <= ${p2}${resourceCondition}
        ORDER BY m."createdAt" DESC, m.id DESC
        LIMIT ${p3}
      )`);
      params.push(target.threadId, target.createdAt, withPreviousMessages + 1);
      paramIdx += 3;

      // Fetch messages after the target (only if requested)
      if (withNextMessages > 0) {
        const p4 = '$' + paramIdx;
        const p5 = '$' + (paramIdx + 1);
        const p6 = '$' + (paramIdx + 2);
        unionQueries.push(`(
          SELECT ${selectColumns}
          FROM ${tableName} m
          WHERE m.thread_id = ${p4}
            AND m."createdAt" > ${p5}${resourceCondition}
          ORDER BY m."createdAt" ASC, m.id ASC
          LIMIT ${p6}
        )`);
        params.push(target.threadId, target.createdAt, withNextMessages);
        paramIdx += 3;
      }
    }

    if (unionQueries.length === 0) return null;

    // When there's only one subquery, we don't need UNION ALL or an outer ORDER BY
    // (the subquery already has its own ORDER BY)
    // When there are multiple subqueries, we join them and sort the combined result
    let finalQuery: string;
    if (unionQueries.length === 1) {
      // Single query - just use it directly (remove outer parentheses for cleaner SQL)
      finalQuery = unionQueries[0]!.slice(1, -1); // Remove ( and )
    } else {
      // Multiple queries - UNION ALL and sort the result
      finalQuery = `SELECT * FROM (${unionQueries.join(' UNION ALL ')}) AS combined ORDER BY "createdAt" ASC, id ASC`;
    }
    const includedRows = await this.#db.readClient.manyOrNone(finalQuery, params);

    // Deduplicate results (messages may appear in multiple context windows)
    const seen = new Set<string>();
    const dedupedRows = includedRows.filter(row => {
      if (seen.has(row.id)) return false;
      seen.add(row.id);
      return true;
    });
    return dedupedRows;
  }

  private parseRow(row: MessageRowFromDB): MastraDBMessage {
    const normalized = this.normalizeMessageRow(row);
    let content = normalized.content;
    try {
      content = JSON.parse(normalized.content);
    } catch {
      // use content as is if it's not JSON
    }
    return {
      id: normalized.id,
      content,
      role: normalized.role as MastraDBMessage['role'],
      createdAt: new Date(normalized.createdAt as string),
      threadId: normalized.threadId,
      resourceId: normalized.resourceId,
      ...(normalized.type && normalized.type !== 'v2' ? { type: normalized.type } : {}),
    } satisfies MastraDBMessage;
  }

  public async listMessagesById({ messageIds }: { messageIds: string[] }): Promise<{ messages: MastraDBMessage[] }> {
    if (messageIds.length === 0) return { messages: [] };
    // Queued rows come back too, with their reserved `threadId`; no read by id filters them.
    const selectStatement = `SELECT id, content, role, type, "createdAt", "createdAtZ", thread_id AS "threadId", "resourceId"`;

    try {
      const tableName = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
      const query = `
        ${selectStatement} FROM ${tableName}
        WHERE id IN (${inPlaceholders(messageIds.length)})
        ORDER BY "createdAt" DESC
      `;
      const resultRows = await this.#db.readClient.manyOrNone(query, messageIds);

      const list = new MessageList().add(
        resultRows.map(row => this.parseRow(row)) as (MastraMessageV1 | MastraDBMessage)[],
        'memory',
      );
      return { messages: list.get.all.db() };
    } catch (error) {
      const mastraError = new MastraError(
        {
          id: createStorageErrorId('PG', 'LIST_MESSAGES_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            messageIds: JSON.stringify(messageIds),
          },
        },
        error,
      );
      this.logger?.error?.(mastraError.toString());
      this.logger?.trackException(mastraError);
      throw mastraError;
    }
  }

  /**
   * Reads one page of messages together with the total row count.
   *
   * Every page query carries a skinny scalar `(SELECT COUNT(*) ...)` subquery that
   * reports the total over the whole WHERE result on the same statement as the page,
   * so the page costs one database round-trip instead of two. The page and the count
   * also come from one snapshot, so the count always describes the returned rows. A
   * separate `COUNT(*)` runs only as a fallback when the page is empty and the caller
   * asked for a page after the last row, because there is then no row to carry the
   * count on.
   */
  async #fetchMessagePage({
    selectStatement,
    tableName,
    whereClause,
    orderByStatement,
    queryParams,
    perPageInput,
    perPage,
    offset,
    includeTotal = true,
  }: {
    selectStatement: string;
    tableName: string;
    whereClause: string;
    orderByStatement: string;
    queryParams: any[];
    perPageInput: number | false | undefined;
    perPage: number;
    offset: number;
    includeTotal?: boolean;
  }): Promise<{ total: number; messages: MessageRowFromDB[]; hasMore?: boolean }> {
    // When the caller does not need `total` (e.g. agent last-N reads), skip the
    // `COUNT(*)` subquery entirely. For a bounded page we peek one extra row
    // (LIMIT perPage + 1) so `hasMore` can be derived without counting the whole
    // thread. `total` is not a real count in this path, so callers must not use it.
    if (includeTotal === false && perPageInput !== false) {
      const peekLimit = perPage + 1;
      const rows =
        (await this.#db.readClient.manyOrNone<MessageRowFromDB>(
          `${selectStatement} FROM ${tableName} ${whereClause} ${orderByStatement} LIMIT $${queryParams.length + 1} OFFSET $${queryParams.length + 2}`,
          [...queryParams, peekLimit, offset],
        )) || [];
      const hasMore = rows.length > perPage;
      const messages = hasMore ? rows.slice(0, perPage) : rows;
      return { total: offset + messages.length, messages, hasMore };
    }

    // `perPageInput === false` means "every row", so no LIMIT is applied.
    const limitClause =
      perPageInput === false ? '' : ` LIMIT $${queryParams.length + 1} OFFSET $${queryParams.length + 2}`;
    const dataParams = perPageInput === false ? queryParams : [...queryParams, perPage, offset];

    if (includeTotal === false) {
      // Unbounded read (perPageInput === false) that does not need `total`: skip the
      // COUNT(*) subquery. Every matching row is returned, so `hasMore` is false.
      const rows =
        (await this.#db.readClient.manyOrNone<MessageRowFromDB>(
          `${selectStatement} FROM ${tableName} ${whereClause} ${orderByStatement}`,
          dataParams,
        )) || [];
      return { total: rows.length, messages: rows, hasMore: false };
    }

    // Use a skinny scalar COUNT(*) subquery rather than COUNT(*) OVER (). The window ran over
    // the full SELECT list, forcing Postgres to materialize/heap-fetch `content` for every
    // matching row before LIMIT. The uncorrelated subquery is evaluated once (InitPlan) and
    // can use an index-only scan, while the outer SELECT is served by an index scan + LIMIT.
    // Both WHERE clauses reference the same positional params, so `dataParams` is unchanged.
    const rows =
      (await this.#db.readClient.manyOrNone<MessageRowFromDB & { __total?: string | number }>(
        `${selectStatement}, (SELECT COUNT(*) FROM ${tableName} ${whereClause}) AS "__total" FROM ${tableName} ${whereClause} ${orderByStatement}${limitClause}`,
        dataParams,
      )) || [];

    if (rows.length > 0) {
      return { total: Number(rows[0]!.__total), messages: rows };
    }
    if (offset === 0) {
      return { total: 0, messages: [] };
    }
    const countResult = await this.#db.readClient.one(`SELECT COUNT(*) FROM ${tableName} ${whereClause}`, queryParams);
    return { total: parseInt(countResult.count, 10), messages: [] };
  }

  public async listMessages(args: StorageListMessagesInput): Promise<StorageListMessagesOutput> {
    const {
      threadId,
      resourceId,
      include,
      filter,
      perPage: perPageInput,
      page = 0,
      orderBy,
      includeTotal = true,
    } = args;

    const threadIds = (Array.isArray(threadId) ? threadId : [threadId]).filter(
      (id): id is string => typeof id === 'string',
    );

    if (threadIds.length === 0 || threadIds.some(id => !id.trim())) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'LIST_MESSAGES', 'INVALID_THREAD_ID'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: Array.isArray(threadId) ? String(threadId) : String(threadId) },
        },
        new Error('threadId must be a non-empty string or array of non-empty strings'),
      );
    }
    for (const id of threadIds) assertNotQueueThreadId(id, 'listMessages');

    if (page < 0) {
      throw new MastraError({
        id: createStorageErrorId('PG', 'LIST_MESSAGES', 'INVALID_PAGE'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: 'Page number must be non-negative',
        details: {
          threadId: Array.isArray(threadId) ? threadId.join(',') : threadId,
          page,
        },
      });
    }

    const perPage = normalizePerPage(perPageInput, 40);
    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);
    const metadataFilter = validateStorageMetadataFilter(filter?.metadata);

    try {
      const { field, direction } = this.parseOrderBy(orderBy, 'ASC');
      // Order by the raw timestamp column (not COALESCE("${field}Z", "${field}")) so the
      // (thread_id, createdAt DESC) composite index can serve the LIMIT with an index scan
      // instead of materializing/seq-scanning the whole thread. createdAt and createdAtZ
      // always store the same instant (createdAtZ is a TIMESTAMPTZ copy), so row selection
      // under LIMIT is identical. This mirrors the index-safe ordering in _getIncludedMessages.
      const orderByStatement = `ORDER BY "${field}" ${direction}, "id" ${direction}`;

      const selectStatement = `SELECT id, content, role, type, "createdAt", "createdAtZ", thread_id AS "threadId", "resourceId"`;
      const tableName = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });

      const conditions: string[] = [`thread_id IN (${inPlaceholders(threadIds.length)})`];
      const queryParams: any[] = [...threadIds];
      let paramIndex = threadIds.length + 1;

      if (resourceId) {
        conditions.push(`"resourceId" = $${paramIndex++}`);
        queryParams.push(resourceId);
      }

      if (filter?.dateRange?.start) {
        const startOp = filter.dateRange.startExclusive ? '>' : '>=';
        conditions.push(`COALESCE("createdAtZ", "createdAt") ${startOp} $${paramIndex++}`);
        queryParams.push(filter.dateRange.start);
      }

      if (filter?.dateRange?.end) {
        const endOp = filter.dateRange.endExclusive ? '<' : '<=';
        conditions.push(`COALESCE("createdAtZ", "createdAt") ${endOp} $${paramIndex++}`);
        queryParams.push(filter.dateRange.end);
      }

      const whereClause = `WHERE ${conditions.join(' AND ')}`;

      // When perPage is 0 with no includes, there's nothing to return.
      if (perPage === 0 && (!include || include.length === 0)) {
        return { messages: [], total: 0, page, perPage: perPageForResponse, hasMore: false };
      }

      // When perPage is 0 and we have include targets, skip COUNT(*) and data queries.
      // This is the semantic recall path where we only need the included messages.
      if (perPage === 0 && include && include.length > 0) {
        const includeMessages = await this._getIncludedMessages({ include, resourceId });
        if (!includeMessages || includeMessages.length === 0) {
          return { messages: [], total: 0, page, perPage: perPageForResponse, hasMore: false };
        }
        const messagesWithParsedContent = includeMessages.map(row => this.parseRow(row));
        const list = new MessageList().add(messagesWithParsedContent, 'memory');
        return {
          messages: this._sortMessages(list.get.all.db(), field, direction),
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      // The included messages do not depend on the page, so start that read now and
      // let it overlap the page read. The rejection is captured here so a failure of
      // the page read cannot leave this promise unhandled.
      let includeFailure: unknown;
      const includePromise =
        include && include.length > 0
          ? this._getIncludedMessages({ include, resourceId }).catch((error: unknown) => {
              includeFailure = error;
              return null;
            })
          : null;

      let total: number;
      let messages: MessageRowFromDB[];
      let peekedHasMore: boolean | undefined;
      if (metadataFilter) {
        const rows = await this.#db.readClient.manyOrNone(
          `${selectStatement} FROM ${tableName} ${whereClause} ${orderByStatement}`,
          queryParams,
        );
        const filteredRows = (rows || []).filter(row =>
          storageMessageMatchesMetadataFilter(row.content, metadataFilter),
        );
        total = filteredRows.length;
        messages = perPageInput === false ? filteredRows : filteredRows.slice(offset, offset + perPage);
      } else {
        const pageResult = await this.#fetchMessagePage({
          selectStatement,
          tableName,
          whereClause,
          orderByStatement,
          queryParams,
          perPageInput,
          perPage,
          offset,
          includeTotal,
        });
        total = pageResult.total;
        messages = pageResult.messages;
        peekedHasMore = pageResult.hasMore;
      }
      const primaryPageCount = messages.length;

      if (total === 0 && messages.length === 0 && (!include || include.length === 0)) {
        return {
          messages: [],
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      const messageIds = new Set(messages.map(m => m.id));
      if (include && include.length > 0) {
        const includeMessages = await includePromise;
        if (includeFailure) throw includeFailure;
        if (includeMessages) {
          for (const includeMsg of includeMessages) {
            if (!messageIds.has(includeMsg.id)) {
              messages.push(includeMsg);
              messageIds.add(includeMsg.id);
            }
          }
        }
      }

      const messagesWithParsedContent = messages.map(row => this.parseRow(row));

      const list = new MessageList().add(messagesWithParsedContent, 'memory');
      const finalMessages = this._sortMessages(list.get.all.db(), field, direction);

      const threadIdSet = new Set(threadIds);
      const returnedThreadMessageIds = new Set(
        finalMessages.filter(m => m.threadId && threadIdSet.has(m.threadId)).map(m => m.id),
      );
      const allThreadMessagesReturned = returnedThreadMessageIds.size >= total;
      const hasMore =
        peekedHasMore !== undefined
          ? peekedHasMore
          : metadataFilter
            ? perPageInput !== false && offset + primaryPageCount < total
            : perPageInput !== false && !allThreadMessagesReturned && offset + perPage < total;

      return {
        messages: finalMessages,
        total,
        page,
        perPage: perPageForResponse,
        hasMore,
      };
    } catch (error) {
      // Re-throw USER errors (validation errors) directly so callers get proper 400 responses
      if (error instanceof MastraError && error.category === ErrorCategory.USER) {
        throw error;
      }
      const mastraError = new MastraError(
        {
          id: createStorageErrorId('PG', 'LIST_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            threadId: Array.isArray(threadId) ? threadId.join(',') : threadId,
            resourceId: resourceId ?? '',
          },
        },
        error,
      );
      this.logger?.error?.(mastraError.toString());
      this.logger?.trackException(mastraError);
      throw mastraError;
    }
  }

  public async listMessagesByResourceId(
    args: StorageListMessagesByResourceIdInput,
  ): Promise<StorageListMessagesOutput> {
    const { resourceId, include, filter, perPage: perPageInput, page = 0, orderBy, includeTotal = true } = args;

    // Validate that resourceId is provided
    const hasResourceId = resourceId !== undefined && resourceId !== null && resourceId.trim() !== '';
    if (!hasResourceId) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'LIST_MESSAGES_BY_RESOURCE_ID', 'INVALID_QUERY'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: {
            resourceId: resourceId ?? '',
          },
        },
        new Error('resourceId is required'),
      );
    }

    // Validate page parameter
    if (page < 0) {
      throw new MastraError({
        id: createStorageErrorId('PG', 'LIST_MESSAGES_BY_RESOURCE_ID', 'INVALID_PAGE'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: 'Page number must be non-negative',
        details: {
          resourceId,
          page,
        },
      });
    }

    const perPage = normalizePerPage(perPageInput, 40);
    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);
    const metadataFilter = validateStorageMetadataFilter(filter?.metadata);

    try {
      const { field, direction } = this.parseOrderBy(orderBy, 'ASC');
      // Order by the raw timestamp column (not COALESCE("${field}Z", "${field}")) so the
      // (thread_id, createdAt DESC) composite index can serve the LIMIT with an index scan
      // instead of materializing/seq-scanning the whole thread. createdAt and createdAtZ
      // always store the same instant (createdAtZ is a TIMESTAMPTZ copy), so row selection
      // under LIMIT is identical. This mirrors the index-safe ordering in _getIncludedMessages.
      const orderByStatement = `ORDER BY "${field}" ${direction}, "id" ${direction}`;

      const selectStatement = `SELECT id, content, role, type, "createdAt", "createdAtZ", thread_id AS "threadId", "resourceId"`;
      const tableName = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });

      // Build WHERE conditions
      const conditions: string[] = [];
      const queryParams: any[] = [];
      let paramIndex = 1;

      // Add resourceId filter
      conditions.push(`"resourceId" = $${paramIndex++}`);
      queryParams.push(resourceId);

      if (filter?.dateRange?.start) {
        const startOp = filter.dateRange.startExclusive ? '>' : '>=';
        conditions.push(`COALESCE("createdAtZ", "createdAt") ${startOp} $${paramIndex++}`);
        queryParams.push(filter.dateRange.start);
      }

      if (filter?.dateRange?.end) {
        const endOp = filter.dateRange.endExclusive ? '<' : '<=';
        conditions.push(`COALESCE("createdAtZ", "createdAt") ${endOp} $${paramIndex++}`);
        queryParams.push(filter.dateRange.end);
      }

      const whereClause = `WHERE ${conditions.join(' AND ')}`;

      // When perPage is 0 with no includes, there's nothing to return.
      if (perPage === 0 && (!include || include.length === 0)) {
        return { messages: [], total: 0, page, perPage: perPageForResponse, hasMore: false };
      }

      // Fast path: when perPage is 0 and include is provided, skip COUNT(*) and the
      // main data query entirely. This is the semantic recall path where only included
      // (vector-matched) messages are needed. Skipping the COUNT(*) avoids scanning
      // the entire thread which was a major source of latency for large threads.
      if (perPage === 0 && include && include.length > 0) {
        const includeMessages = await this._getIncludedMessages({ include, resourceId });
        if (!includeMessages || includeMessages.length === 0) {
          return {
            messages: [],
            total: 0,
            page,
            perPage: perPageForResponse,
            hasMore: false,
          };
        }

        const messagesWithParsedContent = includeMessages.map(row => this.parseRow(row));
        const list = new MessageList().add(messagesWithParsedContent, 'memory');

        return {
          messages: this._sortMessages(list.get.all.db(), field, direction),
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      // The included messages do not depend on the page, so start that read now and
      // let it overlap the page read. The rejection is captured here so a failure of
      // the page read cannot leave this promise unhandled.
      let includeFailure: unknown;
      const includePromise =
        include && include.length > 0
          ? this._getIncludedMessages({ include, resourceId }).catch((error: unknown) => {
              includeFailure = error;
              return null;
            })
          : null;

      let total: number;
      let messages: MessageRowFromDB[];
      let peekedHasMore: boolean | undefined;
      if (metadataFilter) {
        const rows = await this.#db.readClient.manyOrNone(
          `${selectStatement} FROM ${tableName} ${whereClause} ${orderByStatement}`,
          queryParams,
        );
        const filteredRows = (rows || []).filter(row =>
          storageMessageMatchesMetadataFilter(row.content, metadataFilter),
        );
        total = filteredRows.length;
        messages = perPageInput === false ? filteredRows : filteredRows.slice(offset, offset + perPage);
      } else {
        const pageResult = await this.#fetchMessagePage({
          selectStatement,
          tableName,
          whereClause,
          orderByStatement,
          queryParams,
          perPageInput,
          perPage,
          offset,
          includeTotal,
        });
        total = pageResult.total;
        messages = pageResult.messages;
        peekedHasMore = pageResult.hasMore;
      }

      if (total === 0 && messages.length === 0 && (!include || include.length === 0)) {
        return {
          messages: [],
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      const messageIds = new Set(messages.map(m => m.id));
      if (include && include.length > 0) {
        const includeMessages = await includePromise;
        if (includeFailure) throw includeFailure;
        if (includeMessages) {
          for (const includeMsg of includeMessages) {
            if (!messageIds.has(includeMsg.id)) {
              messages.push(includeMsg);
              messageIds.add(includeMsg.id);
            }
          }
        }
      }

      const messagesWithParsedContent = messages.map(row => this.parseRow(row));

      const list = new MessageList().add(messagesWithParsedContent, 'memory');
      const finalMessages = this._sortMessages(list.get.all.db(), field, direction);

      const hasMore = peekedHasMore !== undefined ? peekedHasMore : perPageInput !== false && offset + perPage < total;

      return {
        messages: finalMessages,
        total,
        page,
        perPage: perPageForResponse,
        hasMore,
      };
    } catch (error) {
      // Re-throw USER errors (validation errors) directly so callers get proper 400 responses
      if (error instanceof MastraError && error.category === ErrorCategory.USER) {
        throw error;
      }
      const mastraError = new MastraError(
        {
          id: createStorageErrorId('PG', 'LIST_MESSAGES_BY_RESOURCE_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            resourceId: resourceId ?? '',
          },
        },
        error,
      );
      this.logger?.error?.(mastraError.toString());
      this.logger?.trackException(mastraError);
      throw mastraError;
    }
  }

  async saveMessages({
    messages,
    fence: explicitFence,
  }: {
    messages: MastraDBMessage[];
    fence?: RunFence;
  }): Promise<{ messages: MastraDBMessage[] }> {
    if (messages.length === 0) return { messages: [] };
    for (const message of messages) assertNotQueueThreadId(message.threadId, 'saveMessages');
    const fence = resolveRunFence(this, explicitFence);

    const threadId = messages[0]?.threadId;
    if (!threadId) {
      throw new MastraError({
        id: createStorageErrorId('PG', 'SAVE_MESSAGES', 'FAILED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        text: `Thread ID is required`,
      });
    }

    try {
      const tableName = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
      const threadIds = new Set<string>();
      for (const message of messages) {
        if (!message.threadId) {
          throw new Error(
            `Expected to find a threadId for message, but couldn't find one. An unexpected error has occurred.`,
          );
        }
        if (!message.resourceId) {
          throw new Error(
            `Expected to find a resourceId for message, but couldn't find one. An unexpected error has occurred.`,
          );
        }
        threadIds.add(message.threadId);
      }

      const threadNotFound = (missingThreadId: string) =>
        new MastraError({
          id: createStorageErrorId('PG', 'SAVE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Thread ${missingThreadId} not found`,
          details: {
            threadId: missingThreadId,
          },
        });

      // Sorted because a save can move rows out of a thread it does not lock: unsorted, it could
      // deadlock with a deleteThread of that thread or another save of the same rows.
      const messagesToSave = sortInMessageLockOrder(dedupeMessagesForSave(messages), message => message.id);
      await this.#db.client.tx(async t => {
        // A missing thread, including one deleted by a concurrent writer, has no row to lock.
        const [locked] = await runFencedFlight(
          t,
          this.#runFencesTable(),
          fence,
          'saveMessages',
          () => [this.#lockThreads(t, [...threadIds])] as const,
        );
        for (const threadIdToCheck of threadIds) {
          if (!locked.has(threadIdToCheck)) throw threadNotFound(threadIdToCheck);
        }
        if (sendsFlightsTogether(t) && messagesToSave.length <= MAX_MESSAGES_PER_INSERT) {
          const writes = [this.#messageUpsert(tableName, messagesToSave), this.#threadTouch(threadIds)];
          await runFlight(t, () => this.#sendStatements(t, writes), { commit: true });
        } else {
          // Building ahead pays off only for one batch travelling together; several would all be held at
          // once. So each batch is built when sent, and the threads' updatedAt taken after the upserts.
          await this.#saveMessagesInTurn(t, tableName, messagesToSave, threadIds);
        }
      }, READ_COMMITTED_READ_ONLY_UNTIL_BEGIN);

      const messagesWithParsedContent = messages.map(message => {
        if (typeof message.content === 'string') {
          try {
            return { ...message, content: JSON.parse(message.content) };
          } catch {
            return message;
          }
        }
        return message;
      });

      const list = new MessageList().add(messagesWithParsedContent as (MastraMessageV1 | MastraDBMessage)[], 'memory');
      return { messages: list.get.all.db() };
    } catch (error) {
      if (error instanceof MastraError || isRunFenceConflictError(error)) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'SAVE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            threadId,
          },
        },
        error,
      );
    }
  }

  /** The writes of a message save sent one at a time: each upsert batch, then the threads' `updatedAt`. */
  async #saveMessagesInTurn(
    t: Queryable,
    tableName: string,
    messagesToSave: MastraDBMessage[],
    threadIds: Set<string>,
  ): Promise<void> {
    for (let offset = 0; offset < messagesToSave.length; offset += MAX_MESSAGES_PER_INSERT) {
      const { query, values } = this.#messageUpsert(
        tableName,
        messagesToSave.slice(offset, offset + MAX_MESSAGES_PER_INSERT),
      );
      await t.none(query, values);
    }
    const { query, values } = this.#threadTouch(threadIds);
    await t.none(query, values);
  }

  /** The upsert of one batch of messages. */
  #messageUpsert(tableName: string, batch: MastraDBMessage[]): SqlStatement {
    const values: unknown[] = [];
    const valuePlaceholders = batch
      .map((message, messageIndex) => {
        const createdAt = toUtcISOString(message.createdAt || new Date());
        values.push(
          message.id,
          message.threadId,
          typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
          createdAt,
          createdAt,
          message.role,
          message.type || 'v2',
          message.resourceId,
        );

        const paramOffset = messageIndex * MESSAGE_INSERT_BIND_PARAMETERS;
        return `(${Array.from(
          { length: MESSAGE_INSERT_BIND_PARAMETERS },
          (_, paramIndex) => `$${paramOffset + paramIndex + 1}`,
        ).join(', ')})`;
      })
      .join(', ');

    // A queued signal saved under its own thread becomes a message that takes the saved
    // createdAt; any other existing row keeps its createdAt.
    const ownQueueThread = `m.thread_id IN ('${pendingQueueThreadId('')}' || EXCLUDED.thread_id, '${takenQueueThreadId('')}' || EXCLUDED.thread_id, '${queuedQueueThreadId('')}' || EXCLUDED.thread_id)`;
    return {
      query: `INSERT INTO ${tableName} AS m (id, thread_id, content, "createdAt", "createdAtZ", role, type, "resourceId")
             VALUES ${valuePlaceholders}
             ON CONFLICT (id) DO UPDATE SET
              thread_id = EXCLUDED.thread_id,
              content = EXCLUDED.content,
              role = EXCLUDED.role,
              type = EXCLUDED.type,
              "resourceId" = EXCLUDED."resourceId",
              "createdAt" = CASE WHEN ${ownQueueThread} THEN EXCLUDED."createdAt" ELSE m."createdAt" END,
              "createdAtZ" = CASE WHEN ${ownQueueThread} THEN EXCLUDED."createdAtZ" ELSE m."createdAtZ" END`,
      values,
    };
  }

  /** Sets the `updatedAt` of every thread a message save wrote to, stamped now, in one statement. */
  #threadTouch(threadIds: Set<string>): SqlStatement {
    const threadTableName = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
    const now = toUtcISOString(new Date());
    return {
      query: `UPDATE ${threadTableName}
              SET
                "updatedAt" = $1,
                "updatedAtZ" = $2
              WHERE id = ANY($3::text[])`,
      values: [now, now, [...threadIds]],
    };
  }

  /** Issues `statements` on `t` in order and returns their promises, one per statement, for a commit flight. */
  #sendStatements(t: Queryable, statements: SqlStatement[]): Promise<null>[] {
    return statements.map(({ query, values }) => t.none(query, values));
  }

  async updateMessages({
    messages,
    fence: explicitFence,
  }: {
    messages: (Partial<Omit<MastraDBMessage, 'createdAt'>> & {
      id: string;
      content?: {
        metadata?: MastraMessageContentV2['metadata'];
        content?: MastraMessageContentV2['content'];
      };
    })[];
    fence?: RunFence;
  }): Promise<MastraDBMessage[]> {
    if (messages.length === 0) {
      return [];
    }
    for (const message of messages) assertNotQueueThreadId(message.threadId, 'updateMessages');
    const fence = resolveRunFence(this, explicitFence);

    const messageIds = messages.map(m => m.id);

    const selectQuery = `SELECT id, content, role, type, "createdAt", "createdAtZ", thread_id AS "threadId", "resourceId" FROM ${getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) })} WHERE id IN (${inPlaceholders(messageIds.length)})`;

    // A queued signal is not a message yet, so it counts as missing. The update below goes by id
    // after this unlocked read, which is exact while ids are unique.
    const existingMessagesDb = (await this.#db.client.manyOrNone(selectQuery, messageIds)).filter(
      row => !isQueueThreadId(row.threadId),
    );

    if (existingMessagesDb.length === 0) {
      return [];
    }

    // Updated in lock order: a concurrent save can be moving these rows without holding their thread.
    const existingMessages: MastraDBMessage[] = sortInMessageLockOrder(existingMessagesDb, row => row.id).map(msg => {
      if (typeof msg.content === 'string') {
        try {
          msg.content = JSON.parse(msg.content);
        } catch {
          // ignore if not valid json
        }
      }
      return msg as MastraDBMessage;
    });

    const threadIdsToUpdate = new Set<string>();

    await this.#db.client.tx(async t => {
      if (fence) await assertRunFence(t, this.#runFencesTable(), fence, 'updateMessages');
      await this.#lockThreads(t, [
        ...existingMessages.map(message => message.threadId!),
        ...messages.flatMap(message => (message.threadId ? [message.threadId] : [])),
      ]);
      const queries = [];
      const columnMapping: Record<string, string> = {
        threadId: 'thread_id',
      };

      for (const existingMessage of existingMessages) {
        const updatePayload = messages.find(m => m.id === existingMessage.id);
        if (!updatePayload) continue;

        const { id, ...fieldsToUpdate } = updatePayload;
        if (Object.keys(fieldsToUpdate).length === 0) continue;

        threadIdsToUpdate.add(existingMessage.threadId!);
        if (updatePayload.threadId && updatePayload.threadId !== existingMessage.threadId) {
          threadIdsToUpdate.add(updatePayload.threadId);
        }

        const setClauses: string[] = [];
        const values: any[] = [];
        let paramIndex = 1;

        const updatableFields = { ...fieldsToUpdate };

        if (updatableFields.content) {
          const newContent = {
            ...existingMessage.content,
            ...updatableFields.content,
            ...(existingMessage.content?.metadata && updatableFields.content.metadata
              ? {
                  metadata: {
                    ...existingMessage.content.metadata,
                    ...updatableFields.content.metadata,
                  },
                }
              : {}),
          };
          setClauses.push(`content = $${paramIndex++}`);
          values.push(newContent);
          delete updatableFields.content;
        }

        for (const key in updatableFields) {
          if (Object.prototype.hasOwnProperty.call(updatableFields, key)) {
            const dbColumn = columnMapping[key] || key;
            setClauses.push(`"${dbColumn}" = $${paramIndex++}`);
            values.push(updatableFields[key as keyof typeof updatableFields]);
          }
        }

        if (setClauses.length > 0) {
          values.push(id);
          const sql = `UPDATE ${getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) })} SET ${setClauses.join(', ')} WHERE id = $${paramIndex}`;
          queries.push(t.none(sql, values));
        }
      }

      if (threadIdsToUpdate.size > 0) {
        const threadIds = Array.from(threadIdsToUpdate);
        queries.push(
          t.none(
            `UPDATE ${getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) })} SET "updatedAt" = NOW(), "updatedAtZ" = NOW() WHERE id IN (${inPlaceholders(threadIds.length)})`,
            threadIds,
          ),
        );
      }

      if (queries.length > 0) {
        await t.batch(queries);
      }
    }, READ_COMMITTED);

    const updatedMessages = (await this.#db.client.manyOrNone<MessageRowFromDB>(selectQuery, messageIds)).filter(
      row => !isQueueThreadId(row.threadId),
    );

    return (updatedMessages || []).map((row: MessageRowFromDB) => {
      const message = this.normalizeMessageRow(row);
      if (typeof message.content === 'string') {
        try {
          return { ...message, content: JSON.parse(message.content) } as MastraDBMessage;
        } catch {
          /* ignore */
        }
      }
      return message as MastraDBMessage;
    });
  }

  async deleteMessages(messageIds: string[], options?: { fence?: RunFence }): Promise<void> {
    if (!messageIds || messageIds.length === 0) {
      return;
    }
    const fence = resolveRunFence(this, options?.fence);

    try {
      const messageTableName = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
      const threadTableName = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });

      await this.#db.client.tx(async t => {
        if (fence) await assertRunFence(t, this.#runFencesTable(), fence, 'deleteMessages');
        const placeholders = messageIds.map((_, idx) => `$${idx + 1}`).join(',');
        // A queued signal is not a message; `cancelPendingSignals` removes a pending one.
        // This unlocked read decides which ids are queued and the delete goes by id, which is exact
        // while ids are unique; no SQL here tests the prefix.
        const kept = (
          await t.manyOrNone<{ id: string; thread_id: string | null }>(
            `SELECT id, thread_id FROM ${messageTableName} WHERE id IN (${placeholders})`,
            messageIds,
          )
        ).filter(row => !isQueueThreadId(row.thread_id));
        if (kept.length === 0) return;

        const threadIds = [...new Set(kept.flatMap(row => (row.thread_id ? [row.thread_id] : [])))];

        await this.#lockThreads(t, threadIds);
        await t.none(
          `WITH locked AS (
             SELECT id FROM ${messageTableName} WHERE id = ANY($1::text[]) ORDER BY ${MESSAGE_LOCK_ORDER} FOR UPDATE
           )
           DELETE FROM ${messageTableName} m USING locked WHERE m.id = locked.id`,
          [kept.map(row => row.id)],
        );

        if (threadIds.length > 0) {
          await t.none(
            `UPDATE ${threadTableName} SET "updatedAt" = NOW(), "updatedAtZ" = NOW() WHERE id IN (${inPlaceholders(threadIds.length)})`,
            threadIds,
          );
        }
      }, READ_COMMITTED);
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'DELETE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { messageIds: messageIds.join(', ') },
        },
        error,
      );
    }
  }

  // ============================================
  // Pending Agent Signals
  //
  // Lock order: a transaction that locks a thread row and message rows locks
  // the thread row first, and statements that lock several message rows take
  // them in MESSAGE_LOCK_ORDER. Sends with a run and claims hold a shared lock
  // on the thread row while they check its signal run and write; a close holds
  // it exclusively from before it reads any message row until it has cleared
  // the signal run. Every transaction here starts at READ COMMITTED, so each
  // statement after a lock wait sees what committed during the wait.
  // ============================================

  #signalError(operation: string, error: unknown, details: Record<string, string>): MastraError {
    return new MastraError(
      {
        id: createStorageErrorId('PG', operation, 'FAILED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details,
      },
      error,
    );
  }

  /**
   * Signal rows as messages of `threadId` carrying `resourceId`, the thread's current one, ordered
   * by createdAt, then id in code unit order.
   */
  #toSignalMessages(
    threadId: string,
    resourceId: string | null | undefined,
    rows: MessageRowFromDB[],
  ): MastraDBMessage[] {
    return rows
      .map(row => {
        const { resourceId: _stored, ...message } = this.parseRow(row);
        return { ...message, threadId, ...(resourceId && { resourceId }) } as MastraDBMessage;
      })
      .sort((a, b) => {
        const byCreatedAt = a.createdAt.getTime() - b.createdAt.getTime();
        if (byCreatedAt !== 0) return byCreatedAt;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
  }

  async setSignalRun({ threadId, runId }: { threadId: string; runId: string }): Promise<void> {
    assertNotQueueThreadId(threadId, 'setSignalRun');
    const threadsTable = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
    try {
      const messagesTable = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
      await this.#db.client.tx(async t => {
        // Exclusive like a close, so a queued send sees either the run it replaces or this one.
        const thread = await t.oneOrNone<{ signalRunId: string | null }>(
          `SELECT "signalRunId" FROM ${threadsTable} WHERE id = $1 FOR UPDATE`,
          [threadId],
        );
        if (!thread) return;
        // The run the queued rows waited for is gone. With no run recorded, a store that predates
        // queued rows closed it without releasing them.
        const release = thread.signalRunId !== runId;
        await runFlight(t, () => this.#sendSignalRunSet(t, { threadsTable, messagesTable, threadId, runId, release }), {
          commit: true,
        });
      }, READ_COMMITTED_READ_ONLY_UNTIL_BEGIN);
    } catch (error) {
      throw this.#signalError('SET_SIGNAL_RUN', error, { threadId, runId });
    }
  }

  async tryAdmitSignalRun({
    threadId,
    resourceId,
    fence,
    predecessor,
    resume = false,
    inputIds = [],
  }: {
    threadId: string;
    resourceId: string;
    fence: RunFence;
    predecessor?: { fence: RunFence; consumedIds: string[] };
    resume?: boolean;
    inputIds?: string[];
  }): Promise<{ acquired: true } | { acquired: false; holder: string | null; inputGone?: true }> {
    assertNotQueueThreadId(threadId, 'tryAdmitSignalRun');
    if (predecessor?.fence.runId === fence.runId) {
      throw new MastraError({
        id: createStorageErrorId('PG', 'TRY_ADMIT_SIGNAL_RUN', 'INVALID_PREDECESSOR'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: 'A run cannot be its own predecessor',
        details: { threadId, runId: fence.runId },
      });
    }
    const threadsTable = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
    const messagesTable = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
    const inputs = [...new Set(inputIds)];
    try {
      return await this.#db.client.tx(
        async t => {
          // One flight, in lock order: fence rows before the thread row, as every fenced write locks them. The two
          // fence rows go in run id order, so two admissions that name each other as predecessor cannot deadlock.
          const assertFence = () => this.#assertUnretiredFence(t, fence, 'tryAdmitSignalRun');
          const lockThread = () =>
            t.oneOrNone<{ resourceId: string; signalRunId: string | null }>(
              `SELECT "resourceId", "signalRunId" FROM ${threadsTable} WHERE id = $1 FOR UPDATE`,
              [threadId],
            );
          let raised = true;
          let thread: Awaited<ReturnType<typeof lockThread>>;
          if (!predecessor) {
            [, thread] = await runFlight(t, () => [assertFence(), lockThread()] as const);
          } else if (Buffer.compare(Buffer.from(predecessor.fence.runId), Buffer.from(fence.runId)) < 0) {
            [raised, , thread] = await runFlight(
              t,
              () => [this.#raiseFence(t, predecessor.fence), assertFence(), lockThread()] as const,
            );
          } else {
            [, raised, thread] = await runFlight(
              t,
              () => [assertFence(), this.#raiseFence(t, predecessor.fence), lockThread()] as const,
            );
          }
          const notFound = () =>
            new MastraError({
              id: createStorageErrorId('PG', 'TRY_ADMIT_SIGNAL_RUN', 'THREAD_NOT_FOUND'),
              domain: ErrorDomain.STORAGE,
              category: ErrorCategory.USER,
              text: `Thread ${threadId} not found for resource ${resourceId}`,
              details: { threadId, resourceId },
            });
          if (!thread) throw notFound();
          const holder = thread.signalRunId ?? null;
          // Already the signal run (a retry of an admission that committed, or a resume of a run whose thread has
          // since moved to another resource): answered as admitted below, with nothing checked or moved, so rows
          // sent to it meanwhile stay claimable. Throwing rolls back a predecessor raise.
          if (holder === fence.runId) throw new SignalRunAdmissionRollback(holder);
          if (thread.resourceId !== resourceId) throw notFound();
          if (predecessor) {
            // A refused raise must not survive either: throwing rolls back the raise of a run that moved on.
            if (!raised || holder !== predecessor.fence.runId) throw new SignalRunAdmissionRollback(holder);
          } else if (holder !== null) {
            return { acquired: false as const, holder };
          }
          const results = await runFlight(
            t,
            () => [
              // With a predecessor, its close and then the transfer: its unconsumed taken rows and the queued
              // rows go back to pending. Without one, queued rows go to pending as `setSignalRun` does.
              ...(predecessor
                ? [
                    ...this.#sendSignalRunClose(t, {
                      threadsTable,
                      messagesTable,
                      threadId,
                      runId: predecessor.fence.runId,
                      consumedIds: predecessor.consumedIds,
                      current: true,
                    }),
                    t.none(`UPDATE ${threadsTable} SET "signalRunId" = $2 WHERE id = $1`, [threadId, fence.runId]),
                  ]
                : this.#sendSignalRunSet(t, {
                    threadsTable,
                    messagesTable,
                    threadId,
                    runId: fence.runId,
                    release: true,
                  })),
              // After the settlement, so what it returned to pending waits too.
              ...(resume ? [this.#holdPendingRows(t, messagesTable, threadId)] : []),
              // Last, after the settlement, which may return an input to pending or delete it as consumed.
              ...(inputs.length ? [this.#takeInputRows(t, messagesTable, threadId, inputs)] : []),
            ],
            // The input count below decides whether anything commits.
            { commit: inputs.length === 0 },
          );
          // A missing input throws to roll back everything above.
          if (inputs.length && (results.at(-1) as unknown[]).length < inputs.length) {
            throw new SignalRunAdmissionRollback(holder, true);
          }
          return { acquired: true as const };
          // The raise of a predecessor's fence is a write, which must not run behind a `BEGIN` that failed.
        },
        predecessor ? READ_COMMITTED : READ_COMMITTED_READ_ONLY_UNTIL_BEGIN,
      );
    } catch (error) {
      if (error instanceof SignalRunAdmissionRollback) {
        if (error.holder === fence.runId) return { acquired: true };
        return { acquired: false, holder: error.holder, ...(error.inputGone && { inputGone: true as const }) };
      }
      if (error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw this.#signalError('TRY_ADMIT_SIGNAL_RUN', error, { threadId, runId: fence.runId });
    }
  }

  /**
   * Moves the run's input rows from pending or queued to taken, as a claim would, so a cancel no longer
   * finds them. The caller holds the thread row exclusively and checks the count it returns.
   */
  #takeInputRows(t: Queryable, messagesTable: string, threadId: string, inputs: string[]): Promise<{ id: string }[]> {
    return t.manyOrNone<{ id: string }>(
      `WITH locked AS (
         SELECT id FROM ${messagesTable} WHERE thread_id = ANY($1::text[]) AND id = ANY($2::text[])
         ORDER BY ${MESSAGE_LOCK_ORDER} FOR UPDATE
       )
       UPDATE ${messagesTable} m SET thread_id = $3
       FROM locked WHERE m.id = locked.id
       RETURNING m.id`,
      [[pendingQueueThreadId(threadId), queuedQueueThreadId(threadId)], inputs, takenQueueThreadId(threadId)],
    );
  }

  /** Rejects unless `fence` is the run's current memory fence and its execution has not settled. */
  async #assertUnretiredFence(t: Queryable, fence: RunFence, operation: string): Promise<void> {
    const row = await t.oneOrNone<{ generation: string | number; ownerId: string; retiredAt: string | number | null }>(
      `SELECT generation, "ownerId", "retiredAt" FROM ${this.#runFencesTable()} WHERE "runId" = $1 FOR SHARE`,
      [fence.runId],
    );
    const current = row && { generation: Number(row.generation), ownerId: row.ownerId };
    if (!row || row.retiredAt !== null || !matchesRunFence(current, fence)) {
      throw new RunFenceConflictError(fence, operation);
    }
  }

  /** `fn`'s flight behind the fence check of a claim or close: a `fence` must be `runId`'s current memory fence. */
  async #signalRunFlight<const T extends readonly Promise<unknown>[]>(
    t: Queryable,
    fence: RunFence | undefined,
    runId: string,
    operation: string,
    fn: () => T,
  ) {
    if (fence && fence.runId !== runId) throw new RunFenceConflictError(fence, operation);
    return runFencedFlight(t, this.#runFencesTable(), fence, operation, fn);
  }

  /** The writes of {@link setSignalRun} once the thread is locked, one promise per statement. */
  #sendSignalRunSet(
    t: Queryable,
    {
      threadsTable,
      messagesTable,
      threadId,
      runId,
      release,
    }: { threadsTable: string; messagesTable: string; threadId: string; runId: string; release: boolean },
  ): Promise<null>[] {
    const set = t.none(`UPDATE ${threadsTable} SET "signalRunId" = $2 WHERE id = $1`, [threadId, runId]);
    return release ? [set, this.#releaseQueuedRows(t, messagesTable, threadId)] : [set];
  }

  async getSignalRun({ threadId }: { threadId: string }): Promise<string | null> {
    assertNotQueueThreadId(threadId, 'getSignalRun');
    const threadsTable = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
    try {
      const row = await this.#db.client.oneOrNone<{ signalRunId: string | null }>(
        `SELECT "signalRunId" FROM ${threadsTable} WHERE id = $1`,
        [threadId],
      );
      return row?.signalRunId ?? null;
    } catch (error) {
      throw this.#signalError('GET_SIGNAL_RUN', error, { threadId });
    }
  }

  async enqueuePendingSignal({
    message,
    toRunId,
    queued,
  }: {
    message: MastraDBMessage;
    toRunId?: string;
    queued?: boolean;
  }): Promise<PendingSignalEnqueueResult> {
    const { threadId, resourceId } = message;
    if (!threadId) throw new Error('Thread ID is required');
    if (!resourceId) throw new Error('Resource ID is required');
    assertNotQueueThreadId(threadId, 'enqueuePendingSignal');
    const threadsTable = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
    const messagesTable = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
    const createdAt = toUtcISOString(message.createdAt || new Date());
    // The row has no resource until the save moves it to its thread.
    const insert = (q: Queryable, asQueued = false) =>
      q.none(
        `INSERT INTO ${messagesTable} (id, thread_id, content, "createdAt", "createdAtZ", role, type)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO NOTHING`,
        [
          message.id,
          asQueued ? queuedQueueThreadId(threadId) : pendingQueueThreadId(threadId),
          typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
          createdAt,
          createdAt,
          message.role,
          message.type || 'v2',
        ],
      );

    try {
      if (toRunId === undefined && !queued) {
        await insert(this.#db.client);
        return 'accepted';
      }
      return await this.#db.client.tx(async t => {
        // Shared, so sends to one run do not wait for each other or for a claim, while a close waits
        // for this send.
        const thread = await t.oneOrNone<{ resourceId: string; signalRunId: string | null }>(
          `SELECT "resourceId", "signalRunId" FROM ${threadsTable} WHERE id = $1 FOR SHARE`,
          [threadId],
        );
        if (toRunId !== undefined) {
          if (!thread || thread.resourceId !== resourceId) return 'thread-not-found';
          if (thread.signalRunId !== toRunId) return 'run-closed';
        }
        // A close or a replacing `setSignalRun` holds the row exclusively, so the run read here is
        // still the signal run when this commits and its end releases the queued row.
        await insert(t, !!queued && !!thread?.signalRunId);
        return 'accepted';
      }, READ_COMMITTED);
    } catch (error) {
      throw this.#signalError('ENQUEUE_PENDING_SIGNAL', error, { threadId, messageId: message.id });
    }
  }

  async claimPendingSignals({
    threadId,
    runId,
    consumedIds,
    fence,
  }: {
    threadId: string;
    runId: string;
    consumedIds: string[];
    fence?: RunFence;
  }): Promise<MastraDBMessage[]> {
    assertNotQueueThreadId(threadId, 'claimPendingSignals');
    const threadsTable = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
    const messagesTable = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
    try {
      const { resourceId, rows } = await this.#db.client.tx(async t => {
        // The fence row before the thread row, as every fenced write; held until commit, so a takeover's
        // raise waits for this claim and every later claim of the superseded execution is refused.
        // Shared with sends: a send that commits after the UPDATE below stays pending for this run's
        // next claim or, after the close, for the thread's next run. Claims and sends only read the
        // signal run, so only a write to it (the close or `setSignalRun`) excludes them.
        const [thread] = await this.#signalRunFlight(t, fence, runId, 'claimPendingSignals', () => [
          t.oneOrNone<{ resourceId: string; signalRunId: string | null }>(
            `SELECT "resourceId", "signalRunId" FROM ${threadsTable} WHERE id = $1 FOR SHARE`,
            [threadId],
          ),
        ]);
        if (thread?.signalRunId !== runId) return { resourceId: undefined, rows: [] };
        // Taken rows belong to the thread, not to a run. Without a fence, a second live run taking on
        // this thread is a bug outside storage that this does not guard against; with one, a run whose
        // fence a successor raised is refused. Rows of a run that ended without its close come back
        // here, consumed ones included, instead of staying out of reach.
        const [, claimed] = await runFlight(
          t,
          () => this.#sendPendingSignalsClaim(t, messagesTable, threadId, consumedIds),
          { commit: true },
        );
        return { resourceId: thread.resourceId, rows: claimed };
      }, READ_COMMITTED_READ_ONLY_UNTIL_BEGIN);
      return this.#toSignalMessages(threadId, resourceId, rows);
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#signalError('CLAIM_PENDING_SIGNALS', error, { threadId, runId });
    }
  }

  /**
   * The statements of {@link claimPendingSignals} once the run is known to be current: take the
   * pending rows, then read every taken row the run has not consumed. The read has no row-count
   * check, so it can sit in a commit flight.
   */
  #sendPendingSignalsClaim(
    t: Queryable,
    messagesTable: string,
    threadId: string,
    consumedIds: string[],
  ): readonly [Promise<null>, Promise<MessageRowFromDB[]>] {
    const takenThreadId = takenQueueThreadId(threadId);
    return [
      t.none(
        `WITH locked AS (
           SELECT id FROM ${messagesTable} WHERE thread_id = $1 ORDER BY ${MESSAGE_LOCK_ORDER} FOR UPDATE
         )
         UPDATE ${messagesTable} m SET thread_id = $2
         FROM locked WHERE m.id = locked.id`,
        [pendingQueueThreadId(threadId), takenThreadId],
      ),
      t.manyOrNone<MessageRowFromDB>(
        `SELECT id, content, role, type, "createdAt", "createdAtZ", thread_id AS "threadId", "resourceId"
         FROM ${messagesTable}
         WHERE thread_id = $1 AND id <> ALL($2::text[])`,
        [takenThreadId, consumedIds],
      ),
    ] as const;
  }

  async closeSignalRun({
    threadId,
    runId,
    consumedIds,
    fence,
  }: {
    threadId: string;
    runId: string;
    consumedIds: string[];
    fence?: RunFence;
  }): Promise<void> {
    assertNotQueueThreadId(threadId, 'closeSignalRun');
    const threadsTable = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
    const messagesTable = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
    try {
      await this.#db.client.tx(async t => {
        // Before any message row: a claim holding the shared lock commits first and its rows are
        // settled below. If this run is the signal run, a claim that comes later finds it cleared.
        const [thread] = await this.#signalRunFlight(t, fence, runId, 'closeSignalRun', () => [
          t.oneOrNone<{ signalRunId: string | null }>(
            `SELECT "signalRunId" FROM ${threadsTable} WHERE id = $1 FOR UPDATE`,
            [threadId],
          ),
        ]);
        // Taken rows belong to the thread. Only its signal run gives them back to pending; a later
        // close of an earlier run deletes what that run consumed. Without a fence, a second live run
        // taking on this thread is a bug outside storage that this does not guard against; with one,
        // the close is refused or changes nothing once the run lost the thread. The delete goes by id;
        // ids are assumed unique.
        const current = thread?.signalRunId === runId;
        // A fenced close of a run that is no longer the signal run deletes nothing: whoever moved the
        // signal run on (`tryAdmitSignalRun` with this run as predecessor) settled its rows, and a
        // consumed id left under taken now belongs to that successor.
        if (fence && !current) return;
        await runFlight(
          t,
          () => this.#sendSignalRunClose(t, { threadsTable, messagesTable, threadId, runId, consumedIds, current }),
          { commit: true },
        );
      }, READ_COMMITTED_READ_ONLY_UNTIL_BEGIN);
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#signalError('CLOSE_SIGNAL_RUN', error, { threadId, runId });
    }
  }

  /**
   * The writes of {@link closeSignalRun} once the thread is locked, one promise per statement: settle
   * the taken rows, and when the run is the signal run, release the queued rows and clear it.
   */
  #sendSignalRunClose(
    t: Queryable,
    {
      threadsTable,
      messagesTable,
      threadId,
      runId,
      consumedIds,
      current,
    }: {
      threadsTable: string;
      messagesTable: string;
      threadId: string;
      runId: string;
      consumedIds: string[];
      current: boolean;
    },
  ): Promise<null>[] {
    // One statement locks the thread's taken rows in lock order.
    const settle = t.none(
      `WITH locked AS (
         SELECT id, id = ANY($2::text[]) AS consumed
         FROM ${messagesTable}
         WHERE thread_id = $1
         ORDER BY ${MESSAGE_LOCK_ORDER} FOR UPDATE
       ), deleted AS (
         DELETE FROM ${messagesTable} m USING locked WHERE m.id = locked.id AND locked.consumed
       )
       UPDATE ${messagesTable} m SET thread_id = $3
       FROM locked WHERE m.id = locked.id AND NOT locked.consumed AND $4::boolean`,
      [takenQueueThreadId(threadId), consumedIds, pendingQueueThreadId(threadId), current],
    );
    if (!current) return [settle];
    return [
      settle,
      this.#releaseQueuedRows(t, messagesTable, threadId),
      t.none(`UPDATE ${threadsTable} SET "signalRunId" = NULL WHERE id = $1 AND "signalRunId" = $2`, [threadId, runId]),
    ];
  }

  async cancelPendingSignals({
    threadId,
    ids,
    forRunId,
  }: {
    threadId: string;
    ids: string[];
    forRunId?: string;
  }): Promise<string[]> {
    assertNotQueueThreadId(threadId, 'cancelPendingSignals');
    if (ids.length === 0) return [];
    const threadsTable = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
    const messagesTable = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
    try {
      const deleted = await this.#db.client.tx(async t => {
        // Waits for a close, a transfer or a deletion that holds the thread row, so the delete below
        // reads the rows as that write left them: a row a close put back to pending can be cancelled.
        // A `setSignalRun` updates the row, so the signal run read here holds until the commit.
        const thread = await t.oneOrNone<{ signalRunId: string | null }>(
          `SELECT "signalRunId" FROM ${threadsTable} WHERE id = $1 FOR SHARE`,
          [threadId],
        );
        if (forRunId !== undefined && thread?.signalRunId && thread.signalRunId !== forRunId) return [];
        return t.manyOrNone<{ id: string }>(
          `WITH locked AS (
             SELECT id FROM ${messagesTable}
             WHERE thread_id = ANY($1::text[]) AND id = ANY($2::text[])
             ORDER BY ${MESSAGE_LOCK_ORDER} FOR UPDATE
           )
           DELETE FROM ${messagesTable} m USING locked WHERE m.id = locked.id RETURNING m.id`,
          [[pendingQueueThreadId(threadId), queuedQueueThreadId(threadId)], ids],
        );
      }, READ_COMMITTED);
      const deletedIds = new Set(deleted.map(row => row.id));
      // In the order given; an id named twice was deleted once.
      return ids.filter(id => deletedIds.delete(id));
    } catch (error) {
      throw this.#signalError('CANCEL_PENDING_SIGNALS', error, { threadId });
    }
  }

  async listPendingSignals({ threadId }: { threadId: string }): Promise<MastraDBMessage[]> {
    assertNotQueueThreadId(threadId, 'listPendingSignals');
    const threadsTable = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
    const messagesTable = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
    try {
      // The primary, not a replica: a list after a close or a send must see its writes. The thread's
      // resource is read in the same statement, so rows and resource come from one snapshot.
      const rows = await this.#db.client.manyOrNone<MessageRowFromDB & { threadResourceId: string | null }>(
        `SELECT m.id, m.content, m.role, m.type, m."createdAt", m."createdAtZ", m.thread_id AS "threadId",
                t."resourceId" AS "threadResourceId"
         FROM ${messagesTable} m LEFT JOIN ${threadsTable} t ON t.id = $2
         WHERE m.thread_id = ANY($1::text[])`,
        [[pendingQueueThreadId(threadId), queuedQueueThreadId(threadId)], threadId],
      );
      return this.#toSignalMessages(threadId, rows[0]?.threadResourceId, rows);
    } catch (error) {
      throw this.#signalError('LIST_PENDING_SIGNALS', error, { threadId });
    }
  }

  /**
   * Moves the thread's queued rows to pending. The caller holds the thread row exclusively. Returns
   * the promise of its one statement, so it can sit in a commit flight.
   */
  #releaseQueuedRows(t: Queryable, messagesTable: string, threadId: string): Promise<null> {
    return t.none(
      `WITH locked AS (
         SELECT id FROM ${messagesTable} WHERE thread_id = $1 ORDER BY ${MESSAGE_LOCK_ORDER} FOR UPDATE
       )
       UPDATE ${messagesTable} m SET thread_id = $2
       FROM locked WHERE m.id = locked.id`,
      [queuedQueueThreadId(threadId), pendingQueueThreadId(threadId)],
    );
  }

  /**
   * Moves the thread's pending rows to queued, for a resumed run that takes the thread without being their
   * recipient: they wait for it to end. The caller holds the thread row exclusively. Returns the promise of
   * its one statement, so it can sit in a flight.
   */
  #holdPendingRows(t: Queryable, messagesTable: string, threadId: string): Promise<null> {
    return t.none(
      `WITH locked AS (
         SELECT id FROM ${messagesTable} WHERE thread_id = $1 ORDER BY ${MESSAGE_LOCK_ORDER} FOR UPDATE
       )
       UPDATE ${messagesTable} m SET thread_id = $2
       FROM locked WHERE m.id = locked.id`,
      [pendingQueueThreadId(threadId), queuedQueueThreadId(threadId)],
    );
  }

  async getResourceById({ resourceId }: { resourceId: string }): Promise<StorageResourceType | null> {
    return this.#getResourceById(this.#db.readClient, resourceId);
  }

  async #getResourceById(client: Queryable, resourceId: string): Promise<StorageResourceType | null> {
    const tableName = getTableName({ indexName: TABLE_RESOURCES, schemaName: getSchemaName(this.#schema) });
    const result = await client.oneOrNone<StorageResourceType & { createdAtZ: Date; updatedAtZ: Date }>(
      `SELECT * FROM ${tableName} WHERE id = $1`,
      [resourceId],
    );

    if (!result) {
      return null;
    }

    return {
      id: result.id,
      createdAt: result.createdAtZ || result.createdAt,
      updatedAt: result.updatedAtZ || result.updatedAt,
      workingMemory: result.workingMemory,
      metadata: typeof result.metadata === 'string' ? JSON.parse(result.metadata) : result.metadata,
    };
  }

  async saveResource({ resource }: { resource: StorageResourceType }): Promise<StorageResourceType> {
    return this.#insertResource(this.#db.client, resource);
  }

  async #insertResource(q: Queryable, resource: StorageResourceType): Promise<StorageResourceType> {
    const createdAt = toUtcISOString(resource.createdAt);
    const updatedAt = toUtcISOString(resource.updatedAt);
    // Read `metadata` once and reuse that single normalized value for both the row we insert and
    // the value we return: a getter-backed metadata would otherwise yield different values for the
    // two, or be dropped entirely when it is inherited or non-enumerable, because a spread copy
    // only carries own enumerable properties. Copying the resource first keeps the original key
    // order, so bound parameter positions are unchanged.
    const snapshot = { ...resource };
    const resourceMetadata = Object.hasOwn(snapshot, 'metadata') ? snapshot.metadata : resource.metadata;
    const metadataJson = toPgJson(resourceMetadata);
    const metadata = metadataJson ? JSON.parse(metadataJson) : resourceMetadata;
    await this.#db.insert(
      {
        tableName: TABLE_RESOURCES,
        record: {
          ...snapshot,
          // The object goes in as-is because the shared insert serializes JSONB columns itself;
          // an already-stringified value would be double-encoded into a JSON string scalar and
          // hidden from PostgreSQL's key and containment operators.
          metadata,
          createdAt,
          updatedAt,
        },
      },
      q,
    );

    return { ...snapshot, metadata };
  }

  override async mergeResourceWorkingMemory({
    resourceId,
    merge,
  }: {
    resourceId: string;
    merge: (existing: string | undefined) => string;
  }): Promise<StorageResourceType> {
    const tableName = getTableName({ indexName: TABLE_RESOURCES, schemaName: getSchemaName(this.#schema) });
    const fence = resolveRunFence(this, undefined);

    const callbackError: { error?: unknown } = {};
    try {
      return await this.#db.client.tx(async t => {
        if (fence) await assertRunFence(t, this.#runFencesTable(), fence, 'mergeResourceWorkingMemory');
        const now = new Date().toISOString();
        // Ensure the row exists so concurrent first writes both lock the same row.
        await t.none(
          `INSERT INTO ${tableName} (id, metadata, "createdAt", "createdAtZ", "updatedAt", "updatedAtZ")
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
          [resourceId, toPgJson({}), now, now, now, now],
        );
        await t.one(`SELECT id FROM ${tableName} WHERE id = $1 FOR UPDATE`, [resourceId]);

        const existing = (await this.#getResourceById(t, resourceId))!;
        let workingMemory: string;
        try {
          workingMemory = merge(existing.workingMemory ?? undefined);
        } catch (error) {
          callbackError.error = error;
          throw error;
        }
        const updatedAt = new Date();
        const updatedAtStr = updatedAt.toISOString();

        await t.none(
          `UPDATE ${tableName} SET "workingMemory" = $1, "updatedAt" = $2, "updatedAtZ" = $3 WHERE id = $4`,
          [workingMemory, updatedAtStr, updatedAtStr, resourceId],
        );

        return { ...existing, workingMemory, updatedAt };
      });
    } catch (error) {
      if (error === callbackError.error || error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'MERGE_RESOURCE_WORKING_MEMORY', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { resourceId },
        },
        error,
      );
    }
  }

  async updateResource({
    resourceId,
    workingMemory,
    metadata,
    fence,
  }: {
    resourceId: string;
    workingMemory?: string;
    metadata?: Record<string, unknown>;
    fence?: RunFence;
  }): Promise<StorageResourceType> {
    return this.#fenced(fence, 'updateResource', q => this.#updateResource(q, { resourceId, workingMemory, metadata }));
  }

  async #updateResource(
    q: Queryable,
    {
      resourceId,
      workingMemory,
      metadata,
    }: { resourceId: string; workingMemory?: string; metadata?: Record<string, unknown> },
  ): Promise<StorageResourceType> {
    const existingResource = await this.#getResourceById(q, resourceId);

    if (!existingResource) {
      const newResource: StorageResourceType = {
        id: resourceId,
        workingMemory,
        metadata: metadata || {},
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      return this.#insertResource(q, newResource);
    }

    const updatedResource = {
      ...existingResource,
      workingMemory: workingMemory !== undefined ? workingMemory : existingResource.workingMemory,
      metadata: {
        ...existingResource.metadata,
        ...metadata,
      },
      updatedAt: new Date(),
    };

    const tableName = getTableName({ indexName: TABLE_RESOURCES, schemaName: getSchemaName(this.#schema) });

    const updates: string[] = [];
    const values: any[] = [];
    let paramIndex = 1;

    if (workingMemory !== undefined) {
      updates.push(`"workingMemory" = $${paramIndex}`);
      values.push(workingMemory);
      paramIndex++;
    }

    let metadataJson: string | undefined;
    if (metadata) {
      metadataJson = toPgJson(updatedResource.metadata);
      updates.push(`metadata = $${paramIndex}`);
      values.push(metadataJson);
      paramIndex++;
    }

    const updatedAtStr = updatedResource.updatedAt.toISOString();
    updates.push(`"updatedAt" = $${paramIndex++}`);
    values.push(updatedAtStr);
    updates.push(`"updatedAtZ" = $${paramIndex++}`);
    values.push(updatedAtStr);

    values.push(resourceId);

    await q.none(`UPDATE ${tableName} SET ${updates.join(', ')} WHERE id = $${paramIndex}`, values);

    return metadataJson ? { ...updatedResource, metadata: JSON.parse(metadataJson) } : updatedResource;
  }

  async copyThread(args: StorageCloneThreadInput): Promise<StorageCopyThreadOutput> {
    const { sourceThreadId, newThreadId: providedThreadId, resourceId, title, metadata, options } = args;

    // Get the source thread
    const sourceThread = await this.#getThreadById(this.#db.client, { threadId: sourceThreadId });
    if (!sourceThread) {
      throw new MastraError({
        id: createStorageErrorId('PG', 'CLONE_THREAD', 'SOURCE_NOT_FOUND'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: `Source thread with id ${sourceThreadId} not found`,
        details: { sourceThreadId },
      });
    }

    // Use provided ID or generate a new one
    const newThreadId = providedThreadId || crypto.randomUUID();
    assertNotQueueThreadId(newThreadId, 'copyThread');

    // Check if the new thread ID already exists
    const existingThread = await this.#getThreadById(this.#db.client, { threadId: newThreadId });
    if (existingThread) {
      throw new MastraError({
        id: createStorageErrorId('PG', 'CLONE_THREAD', 'THREAD_EXISTS'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: `Thread with id ${newThreadId} already exists`,
        details: { newThreadId },
      });
    }

    const threadTableName = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
    const messageTableName = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });

    try {
      return await this.#db.client.tx(async t => {
        // Build message query with filters. Only ids (and createdAt for ordering / clone
        // metadata) are read here — content is copied inside the database via
        // INSERT … SELECT and never returned to the JS heap.
        let messageQuery = `SELECT id, "createdAt"
                            FROM ${messageTableName} WHERE thread_id = $1`;
        const messageParams: any[] = [sourceThreadId];
        let paramIndex = 2;

        // Apply date filters
        if (options?.messageFilter?.startDate) {
          messageQuery += ` AND COALESCE("createdAtZ", "createdAt") >= $${paramIndex++}`;
          messageParams.push(options.messageFilter.startDate);
        }
        if (options?.messageFilter?.endDate) {
          messageQuery += ` AND COALESCE("createdAtZ", "createdAt") <= $${paramIndex++}`;
          messageParams.push(options.messageFilter.endDate);
        }

        // Apply message ID filter
        if (options?.messageFilter?.messageIds && options.messageFilter.messageIds.length > 0) {
          messageQuery += ` AND id IN (${options.messageFilter.messageIds.map(() => `$${paramIndex++}`).join(', ')})`;
          messageParams.push(...options.messageFilter.messageIds);
        }

        messageQuery += ` ORDER BY "createdAt" ASC`;

        // Apply message limit (from most recent, so we need to reverse order for limit then sort back)
        if (options?.messageLimit && options.messageLimit > 0) {
          // Get messages ordered DESC to get most recent, limited, then we'll reverse
          const limitQuery = `SELECT * FROM (${messageQuery.replace('ORDER BY "createdAt" ASC', 'ORDER BY "createdAt" DESC')} LIMIT $${paramIndex}) AS limited ORDER BY "createdAt" ASC`;
          messageParams.push(options.messageLimit);
          messageQuery = limitQuery;
        }

        const sourceMessages = await t.manyOrNone<Pick<MessageRowFromDB, 'id' | 'createdAt'>>(
          messageQuery,
          messageParams,
        );

        const now = new Date();
        const nowStr = toUtcISOString(now);

        // Determine the last message ID for clone metadata
        const lastMessageId = sourceMessages.length > 0 ? sourceMessages[sourceMessages.length - 1]!.id : undefined;

        // Create clone metadata
        const cloneMetadata: ThreadCloneMetadata = {
          sourceThreadId,
          clonedAt: now,
          ...(lastMessageId && { lastMessageId }),
        };

        // Create the new thread
        const newThread: StorageThreadType = {
          id: newThreadId,
          resourceId: resourceId || sourceThread.resourceId,
          title: title || (sourceThread.title ? `Clone of ${sourceThread.title}` : ''),
          metadata: {
            ...metadata,
            clone: cloneMetadata,
          },
          createdAt: now,
          updatedAt: now,
        };

        // Insert the new thread
        await t.none(
          `INSERT INTO ${threadTableName} (
            id,
            "resourceId",
            title,
            metadata,
            "createdAt",
            "createdAtZ",
            "updatedAt",
            "updatedAtZ"
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            newThread.id,
            newThread.resourceId,
            newThread.title,
            newThread.metadata ? toPgJson(newThread.metadata) : null,
            nowStr,
            nowStr,
            nowStr,
            nowStr,
          ],
        );

        // Copy messages under new IDs. content/role/type are read from the source row
        // within SQL and never materialized in the JS heap.
        const messageIdMap: Record<string, string> = {};
        const targetResourceId = resourceId || sourceThread.resourceId;

        for (const sourceMsg of sourceMessages) {
          const newMessageId = crypto.randomUUID();
          messageIdMap[sourceMsg.id] = newMessageId;

          const insertResult = await t.query(
            `INSERT INTO ${messageTableName} (id, thread_id, content, "createdAt", "createdAtZ", role, type, "resourceId")
             SELECT $1, $2, content, "createdAt", "createdAtZ", role, type, $3
             FROM ${messageTableName} WHERE id = $4 AND thread_id = $5`,
            [newMessageId, newThreadId, targetResourceId, sourceMsg.id, sourceThreadId],
          );
          if (insertResult.rowCount !== 1) {
            throw new Error(
              `Failed to copy message ${sourceMsg.id}: expected 1 row copied but got ${insertResult.rowCount}`,
            );
          }
        }

        return { thread: newThread, messageIdMap };
      });
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'CLONE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { sourceThreadId, newThreadId },
        },
        error,
      );
    }
  }

  // ============================================
  // Observational Memory Methods
  // ============================================

  private getOMKey(threadId: string | null, resourceId: string): string {
    return threadId ? `thread:${threadId}` : `resource:${resourceId}`;
  }

  /**
   * Runs `fn` in a transaction that holds an advisory lock for one OM lookup key.
   *
   * The table has no unique constraint on ("lookupKey", "generationCount"), and
   * adding one would fail on databases that already contain duplicates. The lock
   * serializes generation creation across processes instead. It is
   * transaction-scoped so it also works behind transaction-pooling proxies.
   */
  async #withOMLookupKeyLock<T>(
    tableName: string,
    lookupKey: string,
    fn: (t: TxClient) => Promise<T>,
    fencedOperation?: string,
  ): Promise<T> {
    const fence = fencedOperation ? resolveRunFence(this, undefined) : undefined;
    return this.#db.client.tx(async t => {
      await t.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${tableName}:${lookupKey}`]);
      if (fence && fencedOperation) await assertRunFence(t, this.#runFencesTable(), fence, fencedOperation);
      return fn(t);
    });
  }

  async #getLatestOMRow(client: Pick<TxClient, 'oneOrNone'>, tableName: string, lookupKey: string): Promise<any> {
    return client.oneOrNone(
      `SELECT * FROM ${tableName} WHERE "lookupKey" = $1 ORDER BY ${OM_GENERATION_ORDER} LIMIT 1`,
      [lookupKey],
    );
  }

  #omTableName(): string {
    return getTableName({ indexName: OM_TABLE, schemaName: getSchemaName(this.#schema) });
  }

  /** Row-locks one OM record by primary key for the rest of the transaction. */
  async #lockOMRow(t: TxClient, tableName: string, id: string): Promise<any> {
    return t.oneOrNone(`SELECT * FROM ${tableName} WHERE id = $1 FOR UPDATE`, [id]);
  }

  /**
   * Writes `assignments` to OM record `id` in one statement when that record is still live.
   * Postgres row-locks the row for the statement, and a row a concurrent rollover is retiring is
   * re-checked against `"supersededBy" IS NULL` once the rollover commits, so a retired row is
   * never written. Returns false when nothing was written (retired or missing); the caller then
   * takes the locked path that redirects to the head.
   */
  async #updateLiveOMRow(tableName: string, id: string, assignments: string, params: unknown[]): Promise<boolean> {
    const nowStr = new Date().toISOString();
    const n = params.length;
    const result = await this.#db.client.query(
      `UPDATE ${tableName} SET ${assignments}, "updatedAt" = $${n + 1}, "updatedAtZ" = $${n + 2} WHERE id = $${n + 3} AND "supersededBy" IS NULL`,
      [...params, nowStr, nowStr, id],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * The live, row-locked record a lifecycle write aimed at `row` lands on: `row` itself while
   * live, otherwise the head of its lookup key (locked, then re-checked — a rollover may retire
   * it between the head read and the lock).
   */
  async #resolveLiveOMRow(t: TxClient, tableName: string, row: any): Promise<any> {
    let current = row;
    for (let hop = 0; current.supersededBy; hop++) {
      const head = hop < OM_MAX_HEAD_HOPS ? await this.#getLatestOMRow(t, tableName, current.lookupKey) : null;
      const locked = head && head.id !== current.id ? await this.#lockOMRow(t, tableName, head.id) : null;
      if (!locked) {
        throw new MastraError({
          id: createStorageErrorId('PG', 'RESOLVE_OBSERVATIONAL_MEMORY_HEAD', 'FAILED'),
          text: `Observational memory record ${row.id} is superseded but no live head was found`,
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: row.id },
        });
      }
      current = locked;
    }
    return current;
  }

  /**
   * Retire every live row that sorts after its key's canonical head, marking it superseded by
   * the head. Rows retired by older adapter versions (which never set `supersededBy`) become
   * frozen. One statement: the head's ordering key is part of the condition, and a row the
   * statement waits on (a head being retired by a concurrent rollover) is re-checked against
   * `"supersededBy" IS NULL` after that rollover commits.
   */
  async #backfillSupersededBy(tableName: string): Promise<void> {
    await this.#db.client.none(
      `UPDATE ${tableName} AS r SET "supersededBy" = h.id
      FROM (
        SELECT DISTINCT ON ("lookupKey") "lookupKey", id, "generationCount", "createdAt"
        FROM ${tableName}
        WHERE "lookupKey" IN (
          SELECT "lookupKey" FROM ${tableName} WHERE "supersededBy" IS NULL GROUP BY "lookupKey" HAVING COUNT(*) > 1
        )
        ORDER BY "lookupKey", ${OM_GENERATION_ORDER}
      ) AS h
      WHERE r."lookupKey" = h."lookupKey"
        AND r."supersededBy" IS NULL
        AND (
          r."generationCount" < h."generationCount"
          OR (r."generationCount" = h."generationCount" AND r."createdAt" > h."createdAt")
          OR (r."generationCount" = h."generationCount" AND r."createdAt" = h."createdAt" AND r.id > h.id)
        )`,
    );
  }

  /**
   * Create the next generation from the stored (live, row-locked) record and retire the stored
   * record in the same transaction. Carried columns are copied in SQL from the stored row, so
   * nothing round-trips through a client-side timezone conversion. Buffered chunks move to the
   * new generation; the cursor, buffering markers, flags, and counters carry over; buffered
   * reflection state does not.
   */
  async #rollOverOMRow(
    t: TxClient,
    tableName: string,
    storedId: string,
    observations: string,
    tokenCount: number,
    newRecordId: string | undefined,
    snapshotMetadata?: Record<string, unknown>,
  ): Promise<ObservationalMemoryRecord> {
    const id = newRecordId ?? crypto.randomUUID();
    const nowStr = new Date().toISOString();
    // The caller's staged metadata (the durable observation cursor) is newer than the stored copy.
    const inserted = await t.one(
      `INSERT INTO ${tableName} (
        id, "lookupKey", scope, "resourceId", "threadId",
        "activeObservations", "activeObservationsPendingUpdate",
        "originType", config, "generationCount", "lastObservedAt", "lastObservedAtZ", "lastReflectionAt", "lastReflectionAtZ",
        "pendingMessageTokens", "totalTokensObserved", "observationTokenCount", "bufferedObservationChunks",
        "isObserving", "isReflecting", "isBufferingObservation", "isBufferingReflection", "lastBufferedAtTokens", "lastBufferedAtTime",
        "observedTimezone", metadata, "supersededBy", "createdAt", "createdAtZ", "updatedAt", "updatedAtZ"
      )
      SELECT
        $1, "lookupKey", scope, "resourceId", "threadId",
        $2, NULL,
        'reflection', config, "generationCount" + 1, "lastObservedAt", "lastObservedAtZ", $4, $5,
        "pendingMessageTokens", "totalTokensObserved", $3, "bufferedObservationChunks",
        false, false, "isBufferingObservation", false, "lastBufferedAtTokens", "lastBufferedAtTime",
        "observedTimezone",
        CASE WHEN $11::jsonb IS NULL THEN metadata ELSE COALESCE(metadata, '{}'::jsonb) || $11::jsonb END,
        NULL, $6, $7, $8, $9
      FROM ${tableName} WHERE id = $10
      RETURNING *`,
      [
        id,
        observations,
        Math.round(tokenCount),
        nowStr,
        nowStr,
        nowStr,
        nowStr,
        nowStr,
        nowStr,
        storedId,
        snapshotMetadata ? JSON.stringify(snapshotMetadata) : null,
      ],
    );

    // Retire the stored record: chunks moved, liveness marker set (never cleared).
    const retired = await t.query(
      `UPDATE ${tableName} SET "supersededBy" = $1, "bufferedObservationChunks" = NULL, "updatedAt" = $2, "updatedAtZ" = $3
      WHERE id = $4 AND "supersededBy" IS NULL`,
      [id, nowStr, nowStr, storedId],
    );
    if (retired.rowCount !== 1) {
      throw new MastraError({
        id: createStorageErrorId('PG', 'CREATE_REFLECTION_GENERATION', 'RETIRE_FAILED'),
        text: `Failed to retire observational memory record ${storedId}`,
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details: { id: storedId },
      });
    }
    return this.parseOMRow(inserted);
  }

  private parseOMRow(row: any): ObservationalMemoryRecord {
    // OM is a new table - use timezone-aware columns (*Z) directly (no legacy fallback needed)
    return {
      id: row.id,
      scope: row.scope,
      threadId: row.threadId || null,
      resourceId: row.resourceId,
      createdAt: new Date(row.createdAtZ),
      updatedAt: new Date(row.updatedAtZ),
      lastObservedAt: row.lastObservedAtZ ? new Date(row.lastObservedAtZ) : undefined,
      originType: row.originType || 'initial',
      generationCount: Number(row.generationCount || 0),
      activeObservations: row.activeObservations || '',
      // Handle new chunk-based structure
      bufferedObservationChunks: row.bufferedObservationChunks
        ? typeof row.bufferedObservationChunks === 'string'
          ? JSON.parse(row.bufferedObservationChunks)
          : row.bufferedObservationChunks
        : undefined,
      // Deprecated fields (for backward compatibility)
      bufferedObservations: row.activeObservationsPendingUpdate || undefined,
      bufferedObservationTokens: row.bufferedObservationTokens ? Number(row.bufferedObservationTokens) : undefined,
      bufferedMessageIds: undefined, // Use bufferedObservationChunks instead
      bufferedReflection: row.bufferedReflection || undefined,
      bufferedReflectionTokens: row.bufferedReflectionTokens ? Number(row.bufferedReflectionTokens) : undefined,
      bufferedReflectionInputTokens: row.bufferedReflectionInputTokens
        ? Number(row.bufferedReflectionInputTokens)
        : undefined,
      reflectedObservationLineCount: row.reflectedObservationLineCount
        ? Number(row.reflectedObservationLineCount)
        : undefined,
      totalTokensObserved: Number(row.totalTokensObserved || 0),
      observationTokenCount: Number(row.observationTokenCount || 0),
      pendingMessageTokens: Number(row.pendingMessageTokens || 0),
      isReflecting: Boolean(row.isReflecting),
      isObserving: Boolean(row.isObserving),
      isBufferingObservation: row.isBufferingObservation === true || row.isBufferingObservation === 'true',
      isBufferingReflection: row.isBufferingReflection === true || row.isBufferingReflection === 'true',
      lastBufferedAtTokens:
        typeof row.lastBufferedAtTokens === 'number'
          ? row.lastBufferedAtTokens
          : parseInt(String(row.lastBufferedAtTokens ?? '0'), 10) || 0,
      lastBufferedAtTime: row.lastBufferedAtTime ? utcFromTimestampWithoutTimeZone(row.lastBufferedAtTime) : null,
      config: row.config ? (typeof row.config === 'string' ? JSON.parse(row.config) : row.config) : {},
      metadata: row.metadata ? (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata) : undefined,
      observedMessageIds: row.observedMessageIds
        ? typeof row.observedMessageIds === 'string'
          ? JSON.parse(row.observedMessageIds)
          : row.observedMessageIds
        : undefined,
      observedTimezone: row.observedTimezone || undefined,
      supersededBy: row.supersededBy ?? null,
    };
  }

  async getObservationalMemory(threadId: string | null, resourceId: string): Promise<ObservationalMemoryRecord | null> {
    try {
      const lookupKey = this.getOMKey(threadId, resourceId);
      const tableName = getTableName({
        indexName: OM_TABLE,
        schemaName: getSchemaName(this.#schema),
      });
      // The head drives lifecycle writes and their retries; a lagging read replica would hand
      // back a retired head and exhaust them, so read it from the primary.
      const result = await this.#getLatestOMRow(this.#db.client, tableName, lookupKey);
      if (!result) return null;
      return this.parseOMRow(result);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'GET_OBSERVATIONAL_MEMORY', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId, resourceId },
        },
        error,
      );
    }
  }

  async getObservationalMemoryHistory(
    threadId: string | null,
    resourceId: string,
    limit: number = 10,
    options?: ObservationalMemoryHistoryOptions,
  ): Promise<ObservationalMemoryRecord[]> {
    try {
      const lookupKey = this.getOMKey(threadId, resourceId);
      const tableName = getTableName({
        indexName: OM_TABLE,
        schemaName: getSchemaName(this.#schema),
      });

      const conditions = [`"lookupKey" = $1`];
      const params: unknown[] = [lookupKey];
      let paramIndex = 2;

      if (options?.recordId !== undefined) {
        conditions.push(`id = $${paramIndex++}`);
        params.push(options.recordId);
      }
      if (options?.from) {
        conditions.push(`"createdAtZ" >= $${paramIndex}`);
        params.push(options.from.toISOString());
        paramIndex++;
      }
      if (options?.to) {
        conditions.push(`"createdAtZ" <= $${paramIndex}`);
        params.push(options.to.toISOString());
        paramIndex++;
      }

      if (options?.groupId !== undefined) {
        conditions.push(`(strpos("activeObservations", $${paramIndex}) > 0 OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof("bufferedObservationChunks") = 'array' THEN "bufferedObservationChunks" ELSE '[]'::jsonb END
          ) AS chunk
          WHERE strpos(chunk->>'observations', $${paramIndex}) > 0
        ))`);
        paramIndex++;
        params.push(`<observation-group id="${options.groupId}"`);
      }
      if (options?.beforeGeneration !== undefined) {
        conditions.push(`"generationCount" < $${paramIndex++}`);
        params.push(options.beforeGeneration);
      }
      if (options?.afterGeneration !== undefined) {
        conditions.push(`"generationCount" > $${paramIndex++}`);
        params.push(options.afterGeneration);
      }
      const order =
        options?.sortDirection === 'ASC' ? `"generationCount" ASC, "createdAt" ASC, id ASC` : OM_GENERATION_ORDER;
      params.push(limit);
      let sql = `SELECT * FROM ${tableName} WHERE ${conditions.join(' AND ')} ORDER BY ${order} LIMIT $${paramIndex}`;
      paramIndex++;

      if (options?.offset != null) {
        params.push(options.offset);
        sql += ` OFFSET $${paramIndex}`;
      }

      const result = await this.#db.readClient.manyOrNone(sql, params);
      if (!result) return [];
      return result.map(row => this.parseOMRow(row));
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'GET_OBSERVATIONAL_MEMORY_HISTORY', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId, resourceId, limit },
        },
        error,
      );
    }
  }

  async initializeObservationalMemory(input: CreateObservationalMemoryInput): Promise<ObservationalMemoryRecord> {
    try {
      const lookupKey = this.getOMKey(input.threadId, input.resourceId);
      // Never reused: a write addressed to a cleared record must not land on its successor.
      // The lookup-key lock below keeps concurrent initializers to one record.
      const id = crypto.randomUUID();
      const now = new Date();

      const record: ObservationalMemoryRecord = {
        id,
        scope: input.scope,
        threadId: input.threadId,
        resourceId: input.resourceId,
        createdAt: now,
        updatedAt: now,
        lastObservedAt: undefined,
        originType: 'initial',
        generationCount: 0,
        activeObservations: '',
        totalTokensObserved: 0,
        observationTokenCount: 0,
        pendingMessageTokens: 0,
        isReflecting: false,
        isObserving: false,
        isBufferingObservation: false,
        isBufferingReflection: false,
        lastBufferedAtTokens: 0,
        lastBufferedAtTime: null,
        config: input.config,
        observedTimezone: input.observedTimezone,
        supersededBy: null,
      };

      const tableName = getTableName({
        indexName: OM_TABLE,
        schemaName: getSchemaName(this.#schema),
      });
      const nowStr = now.toISOString();
      return await this.#withOMLookupKeyLock(tableName, lookupKey, async t => {
        // Another caller (possibly in another process) may have created the record
        // while this one was waiting for the lock. Return theirs instead of adding a duplicate.
        const existing = await this.#getLatestOMRow(t, tableName, lookupKey);
        if (existing) return this.parseOMRow(existing);

        await t.none(
          `INSERT INTO ${tableName} (
          id, "lookupKey", scope, "resourceId", "threadId",
          "activeObservations", "activeObservationsPendingUpdate",
          "originType", config, "generationCount", "lastObservedAt", "lastObservedAtZ", "lastReflectionAt", "lastReflectionAtZ",
          "pendingMessageTokens", "totalTokensObserved", "observationTokenCount",
          "isObserving", "isReflecting", "isBufferingObservation", "isBufferingReflection", "lastBufferedAtTokens", "lastBufferedAtTime",
          "observedTimezone", "createdAt", "createdAtZ", "updatedAt", "updatedAtZ"
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28)`,
          [
            id,
            lookupKey,
            input.scope,
            input.resourceId,
            input.threadId || null,
            '',
            null,
            'initial',
            toPgJson(input.config),
            0,
            null, // lastObservedAt
            null, // lastObservedAtZ
            null, // lastReflectionAt
            null, // lastReflectionAtZ
            0,
            0,
            0,
            false,
            false,
            false, // isBufferingObservation
            false, // isBufferingReflection
            0, // lastBufferedAtTokens
            null, // lastBufferedAtTime
            input.observedTimezone || null,
            nowStr, // createdAt
            nowStr, // createdAtZ
            nowStr, // updatedAt
            nowStr, // updatedAtZ
          ],
        );

        return record;
      });
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'INITIALIZE_OBSERVATIONAL_MEMORY', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: input.threadId, resourceId: input.resourceId },
        },
        error,
      );
    }
  }

  async insertObservationalMemoryRecord(record: ObservationalMemoryRecord): Promise<void> {
    try {
      const lookupKey = this.getOMKey(record.threadId, record.resourceId);
      const tableName = getTableName({
        indexName: OM_TABLE,
        schemaName: getSchemaName(this.#schema),
      });
      const lastObservedAtStr = record.lastObservedAt ? record.lastObservedAt.toISOString() : null;
      const lastBufferedAtTimeStr = record.lastBufferedAtTime ? record.lastBufferedAtTime.toISOString() : null;
      await this.#db.client.none(
        `INSERT INTO ${tableName} (
          id, "lookupKey", scope, "resourceId", "threadId",
          "activeObservations", "activeObservationsPendingUpdate",
          "originType", config, "generationCount", "lastObservedAt", "lastObservedAtZ", "lastReflectionAt", "lastReflectionAtZ",
          "pendingMessageTokens", "totalTokensObserved", "observationTokenCount",
          "observedMessageIds", "bufferedObservationChunks",
          "bufferedReflection", "bufferedReflectionTokens", "bufferedReflectionInputTokens",
          "reflectedObservationLineCount",
          "isObserving", "isReflecting", "isBufferingObservation", "isBufferingReflection",
          "lastBufferedAtTokens", "lastBufferedAtTime",
          "observedTimezone", metadata, "createdAt", "createdAtZ", "updatedAt", "updatedAtZ", "supersededBy"
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36)`,
        [
          record.id,
          lookupKey,
          record.scope,
          record.resourceId,
          record.threadId || null,
          record.activeObservations || '',
          null,
          record.originType || 'initial',
          record.config ? toPgJson(record.config) : null,
          record.generationCount || 0,
          lastObservedAtStr,
          lastObservedAtStr,
          null, // lastReflectionAt
          null, // lastReflectionAtZ
          record.pendingMessageTokens || 0,
          record.totalTokensObserved || 0,
          record.observationTokenCount || 0,
          record.observedMessageIds ? toPgJson(record.observedMessageIds) : null,
          record.bufferedObservationChunks ? toPgJson(record.bufferedObservationChunks) : null,
          record.bufferedReflection || null,
          record.bufferedReflectionTokens ?? null,
          record.bufferedReflectionInputTokens ?? null,
          record.reflectedObservationLineCount ?? null,
          record.isObserving || false,
          record.isReflecting || false,
          record.isBufferingObservation || false,
          record.isBufferingReflection || false,
          record.lastBufferedAtTokens || 0,
          lastBufferedAtTimeStr,
          record.observedTimezone || null,
          record.metadata ? toPgJson(record.metadata) : null,
          record.createdAt.toISOString(),
          record.createdAt.toISOString(),
          record.updatedAt.toISOString(),
          record.updatedAt.toISOString(),
          record.supersededBy ?? null,
        ],
      );
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'INSERT_OBSERVATIONAL_MEMORY_RECORD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: record.id, threadId: record.threadId, resourceId: record.resourceId },
        },
        error,
      );
    }
  }

  async updateActiveObservations(input: UpdateActiveObservationsInput): Promise<void> {
    assertActiveObservationsApplied(await this.commitActiveObservations(input), input.id);
  }

  async commitActiveObservations(input: UpdateActiveObservationsInput): Promise<UpdateActiveObservationsResult> {
    try {
      const tableName = this.#omTableName();
      const nowStr = new Date().toISOString();
      const observedMessageIdsJson = input.observedMessageIds ? toPgJson(input.observedMessageIds) : null;

      const fence = resolveRunFence(this, undefined);
      return await this.#db.client.tx(async t => {
        if (fence) await assertRunFence(t, this.#runFencesTable(), fence, 'commitActiveObservations');
        const row = await this.#lockOMRow(t, tableName, input.id);
        if (!row) {
          throw new MastraError({
            id: createStorageErrorId('PG', 'UPDATE_ACTIVE_OBSERVATIONS', 'NOT_FOUND'),
            text: `Observational memory record not found: ${input.id}`,
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.THIRD_PARTY,
            details: { id: input.id },
          });
        }
        if (row.supersededBy) return { applied: false, reason: 'retired' as const };
        if (
          input.expectedActiveObservations !== undefined &&
          input.expectedActiveObservations !== (row.activeObservations || '')
        ) {
          return { applied: false, reason: 'conflict' as const };
        }

        // The cursor never moves backward.
        const lastObservedAtStr = maxObservationCursor(row.lastObservedAtZ, input.lastObservedAt)!.toISOString();
        await t.none(
          `UPDATE ${tableName} SET
            "activeObservations" = $1,
            "lastObservedAt" = $2,
            "lastObservedAtZ" = $3,
            "pendingMessageTokens" = 0,
            "observationTokenCount" = $4,
            "totalTokensObserved" = "totalTokensObserved" + $5,
            "observedMessageIds" = $6,
            "updatedAt" = $7,
            "updatedAtZ" = $8
          WHERE id = $9`,
          [
            input.observations,
            lastObservedAtStr,
            lastObservedAtStr,
            Math.round(input.tokenCount),
            Math.round(input.tokenCount),
            observedMessageIdsJson,
            nowStr,
            nowStr,
            input.id,
          ],
        );
        return { applied: true };
      });
    } catch (error) {
      if (error instanceof MastraError || isRunFenceConflictError(error)) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'UPDATE_ACTIVE_OBSERVATIONS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: input.id },
        },
        error,
      );
    }
  }

  async createReflectionGeneration(input: CreateReflectionGenerationInput): Promise<ObservationalMemoryRecord> {
    try {
      const { currentRecord } = input;
      const lookupKey = this.getOMKey(currentRecord.threadId, currentRecord.resourceId);
      const tableName = this.#omTableName();
      return await this.#withOMLookupKeyLock(
        tableName,
        lookupKey,
        async t => {
          const row = await this.#lockOMRow(t, tableName, currentRecord.id);
          if (!row) return currentRecord;
          // A retired snapshot creates nothing; the caller adopts the head.
          if (row.supersededBy) return this.parseOMRow(await this.#resolveLiveOMRow(t, tableName, row));
          const stored = this.parseOMRow(row);
          const plan = planReflectionGenerationText({
            storedObservations: stored.activeObservations,
            storedObservationTokenCount: stored.observationTokenCount,
            snapshotObservations: currentRecord.activeObservations,
            snapshotObservationTokenCount: currentRecord.observationTokenCount,
            reflection: input.reflection,
            tokenCount: input.tokenCount,
          });
          // The text was rewritten (not only appended to) since the snapshot: the reflection is stale.
          if (!plan) return stored;
          return this.#rollOverOMRow(
            t,
            tableName,
            stored.id,
            plan.observations,
            plan.tokenCount,
            input.newRecordId,
            currentRecord.metadata,
          );
        },
        'createReflectionGeneration',
      );
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'CREATE_REFLECTION_GENERATION', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { currentRecordId: input.currentRecord.id },
        },
        error,
      );
    }
  }

  async setReflectingFlag(id: string, isReflecting: boolean): Promise<void> {
    try {
      const tableName = getTableName({
        indexName: OM_TABLE,
        schemaName: getSchemaName(this.#schema),
      });
      const nowStr = new Date().toISOString();
      const result = await this.#db.client.query(
        `UPDATE ${tableName} SET "isReflecting" = $1, "updatedAt" = $2, "updatedAtZ" = $3 WHERE id = $4`,
        [isReflecting, nowStr, nowStr, id],
      );

      if (result.rowCount === 0) {
        throw new MastraError({
          id: createStorageErrorId('PG', 'SET_REFLECTING_FLAG', 'NOT_FOUND'),
          text: `Observational memory record not found: ${id}`,
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id, isReflecting },
        });
      }
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'SET_REFLECTING_FLAG', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id, isReflecting },
        },
        error,
      );
    }
  }

  async setObservingFlag(id: string, isObserving: boolean): Promise<void> {
    try {
      const tableName = getTableName({
        indexName: OM_TABLE,
        schemaName: getSchemaName(this.#schema),
      });
      const nowStr = new Date().toISOString();
      const result = await this.#db.client.query(
        `UPDATE ${tableName} SET "isObserving" = $1, "updatedAt" = $2, "updatedAtZ" = $3 WHERE id = $4`,
        [isObserving, nowStr, nowStr, id],
      );

      if (result.rowCount === 0) {
        throw new MastraError({
          id: createStorageErrorId('PG', 'SET_OBSERVING_FLAG', 'NOT_FOUND'),
          text: `Observational memory record not found: ${id}`,
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id, isObserving },
        });
      }
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'SET_OBSERVING_FLAG', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id, isObserving },
        },
        error,
      );
    }
  }

  async setBufferingObservationFlag(id: string, isBuffering: boolean, lastBufferedAtTokens?: number): Promise<void> {
    try {
      const tableName = this.#omTableName();
      const written =
        lastBufferedAtTokens !== undefined
          ? await this.#updateLiveOMRow(tableName, id, `"isBufferingObservation" = $1, "lastBufferedAtTokens" = $2`, [
              isBuffering,
              Math.round(lastBufferedAtTokens),
            ])
          : await this.#updateLiveOMRow(tableName, id, `"isBufferingObservation" = $1`, [isBuffering]);
      if (written) return;
      const nowStr = new Date().toISOString();
      await this.#db.client.tx(async t => {
        const row = await this.#lockOMRow(t, tableName, id);
        if (!row) {
          throw new MastraError({
            id: createStorageErrorId('PG', 'SET_BUFFERING_OBSERVATION_FLAG', 'NOT_FOUND'),
            text: `Observational memory record not found: ${id}`,
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.THIRD_PARTY,
            details: { id, isBuffering, lastBufferedAtTokens: lastBufferedAtTokens ?? null },
          });
        }
        // A retired id is redirected to the head.
        const target = await this.#resolveLiveOMRow(t, tableName, row);
        if (lastBufferedAtTokens !== undefined) {
          await t.none(
            `UPDATE ${tableName} SET "isBufferingObservation" = $1, "lastBufferedAtTokens" = $2, "updatedAt" = $3, "updatedAtZ" = $4 WHERE id = $5`,
            [isBuffering, Math.round(lastBufferedAtTokens), nowStr, nowStr, target.id],
          );
        } else {
          await t.none(
            `UPDATE ${tableName} SET "isBufferingObservation" = $1, "updatedAt" = $2, "updatedAtZ" = $3 WHERE id = $4`,
            [isBuffering, nowStr, nowStr, target.id],
          );
        }
      });
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'SET_BUFFERING_OBSERVATION_FLAG', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id, isBuffering, lastBufferedAtTokens: lastBufferedAtTokens ?? null },
        },
        error,
      );
    }
  }

  async setBufferingReflectionFlag(id: string, isBuffering: boolean): Promise<void> {
    try {
      const tableName = getTableName({
        indexName: OM_TABLE,
        schemaName: getSchemaName(this.#schema),
      });
      const nowStr = new Date().toISOString();
      const result = await this.#db.client.query(
        `UPDATE ${tableName} SET "isBufferingReflection" = $1, "updatedAt" = $2, "updatedAtZ" = $3 WHERE id = $4`,
        [isBuffering, nowStr, nowStr, id],
      );

      if (result.rowCount === 0) {
        throw new MastraError({
          id: createStorageErrorId('PG', 'SET_BUFFERING_REFLECTION_FLAG', 'NOT_FOUND'),
          text: `Observational memory record not found: ${id}`,
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id, isBuffering },
        });
      }
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'SET_BUFFERING_REFLECTION_FLAG', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id, isBuffering },
        },
        error,
      );
    }
  }

  async clearObservationalMemory(threadId: string | null, resourceId: string): Promise<void> {
    try {
      const lookupKey = this.getOMKey(threadId, resourceId);
      const tableName = getTableName({
        indexName: OM_TABLE,
        schemaName: getSchemaName(this.#schema),
      });
      await this.#db.client.none(`DELETE FROM ${tableName} WHERE "lookupKey" = $1`, [lookupKey]);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'CLEAR_OBSERVATIONAL_MEMORY', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId, resourceId },
        },
        error,
      );
    }
  }

  async setPendingMessageTokens(id: string, tokenCount: number): Promise<void> {
    try {
      const tableName = this.#omTableName();
      if (await this.#updateLiveOMRow(tableName, id, `"pendingMessageTokens" = $1`, [Math.round(tokenCount)])) return;
      const nowStr = new Date().toISOString();
      await this.#db.client.tx(async t => {
        const row = await this.#lockOMRow(t, tableName, id);
        if (!row) {
          throw new MastraError({
            id: createStorageErrorId('PG', 'SET_PENDING_MESSAGE_TOKENS', 'NOT_FOUND'),
            text: `Observational memory record not found: ${id}`,
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.THIRD_PARTY,
            details: { id, tokenCount },
          });
        }
        // A retired id is redirected to the head.
        const target = await this.#resolveLiveOMRow(t, tableName, row);
        await t.none(
          `UPDATE ${tableName} SET "pendingMessageTokens" = $1, "updatedAt" = $2, "updatedAtZ" = $3 WHERE id = $4`,
          [Math.round(tokenCount), nowStr, nowStr, target.id],
        );
      });
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'SET_PENDING_MESSAGE_TOKENS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id, tokenCount },
        },
        error,
      );
    }
  }

  async updateObservationalMemoryConfig(input: UpdateObservationalMemoryConfigInput): Promise<void> {
    try {
      const tableName = getTableName({
        indexName: OM_TABLE,
        schemaName: getSchemaName(this.#schema),
      });

      // Read current config
      const selectResult = await this.#db.client.query(`SELECT config FROM ${tableName} WHERE id = $1`, [input.id]);

      if (selectResult.rowCount === 0) {
        throw new MastraError({
          id: createStorageErrorId('PG', 'UPDATE_OM_CONFIG', 'NOT_FOUND'),
          text: `Observational memory record not found: ${input.id}`,
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: input.id },
        });
      }

      const row = selectResult.rows[0];
      const existing: Record<string, unknown> = row.config
        ? typeof row.config === 'string'
          ? JSON.parse(row.config)
          : row.config
        : {};
      const merged = this.deepMergeConfig(existing, input.config);
      const nowStr = new Date().toISOString();

      await this.#db.client.query(
        `UPDATE ${tableName} SET config = $1, "updatedAt" = $2, "updatedAtZ" = $3 WHERE id = $4`,
        [toPgJson(merged), nowStr, nowStr, input.id],
      );
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'UPDATE_OM_CONFIG', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: input.id },
        },
        error,
      );
    }
  }

  // ============================================
  // Async Buffering Methods
  // ============================================

  async updateBufferedObservations(input: UpdateBufferedObservationsInput): Promise<void> {
    await this.appendBufferedObservations(input);
  }

  async appendBufferedObservations(input: UpdateBufferedObservationsInput): Promise<UpdateBufferedObservationsResult> {
    try {
      const tableName = this.#omTableName();
      const nowStr = new Date().toISOString();

      const newChunk: BufferedObservationChunk = {
        id: `ombuf-${globalThis.crypto.randomUUID()}`,
        cycleId: input.chunk.cycleId,
        observations: input.chunk.observations,
        tokenCount: Math.round(input.chunk.tokenCount),
        messageIds: input.chunk.messageIds,
        messageTokens: Math.round(input.chunk.messageTokens ?? 0),
        lastObservedAt: input.chunk.lastObservedAt,
        createdAt: new Date(),
        suggestedContinuation: input.chunk.suggestedContinuation,
        currentTask: input.chunk.currentTask,
        threadTitle: input.chunk.threadTitle,
        extractedValues: input.chunk.extractedValues,
        extractionFailures: input.chunk.extractionFailures,
      };

      const fence = resolveRunFence(this, undefined);
      return await this.#db.client.tx(async t => {
        if (fence) await assertRunFence(t, this.#runFencesTable(), fence, 'appendBufferedObservations');
        const row = await this.#lockOMRow(t, tableName, input.id);
        if (!row) {
          throw new MastraError({
            id: createStorageErrorId('PG', 'UPDATE_BUFFERED_OBSERVATIONS', 'NOT_FOUND'),
            text: `Observational memory record not found: ${input.id}`,
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.THIRD_PARTY,
            details: { id: input.id },
          });
        }
        // A retired id is redirected to the head.
        const target = this.parseOMRow(await this.#resolveLiveOMRow(t, tableName, row));
        const existingChunks = Array.isArray(target.bufferedObservationChunks) ? target.bufferedObservationChunks : [];

        // Skip a retried append (same cycle) and a chunk the cursor already wholly covers.
        if (
          existingChunks.some(existing => existing.cycleId === input.chunk.cycleId) ||
          isBufferedChunkCoveredByCursor(input.chunk.lastObservedAt, target.lastObservedAt)
        ) {
          return { persisted: false, recordId: target.id };
        }

        // lastBufferedAtTime never moves backward (GREATEST ignores NULLs).
        const lastBufferedAtTime = input.lastBufferedAtTime ? input.lastBufferedAtTime.toISOString() : null;
        await t.none(
          `UPDATE ${tableName} SET
            "bufferedObservationChunks" = CASE
              WHEN jsonb_typeof("bufferedObservationChunks") = 'array' THEN "bufferedObservationChunks" || $1::jsonb
              ELSE $1::jsonb
            END,
            "lastBufferedAtTime" = GREATEST("lastBufferedAtTime", $2::timestamp),
            "updatedAt" = $3,
            "updatedAtZ" = $4
          WHERE id = $5`,
          [toPgJson([newChunk]), lastBufferedAtTime, nowStr, nowStr, target.id],
        );
        return { persisted: true, recordId: target.id };
      });
    } catch (error) {
      if (error instanceof MastraError || isRunFenceConflictError(error)) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'UPDATE_BUFFERED_OBSERVATIONS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: input.id },
        },
        error,
      );
    }
  }

  async swapBufferedToActive(input: SwapBufferedToActiveInput): Promise<SwapBufferedToActiveResult> {
    try {
      const tableName = getTableName({
        indexName: OM_TABLE,
        schemaName: getSchemaName(this.#schema),
      });
      const nowStr = new Date().toISOString();

      const fence = resolveRunFence(this, undefined);
      return await this.#db.client.tx(async t => {
        if (fence) await assertRunFence(t, this.#runFencesTable(), fence, 'swapBufferedToActive');
        // Lock the record: activation is computed from (and written back to) the stored state.
        const record = await this.#lockOMRow(t, tableName, input.id);
        if (!record) {
          throw new MastraError({
            id: createStorageErrorId('PG', 'SWAP_BUFFERED_TO_ACTIVE', 'NOT_FOUND'),
            text: `Observational memory record not found: ${input.id}`,
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.THIRD_PARTY,
            details: { id: input.id },
          });
        }

        const emptyResult: SwapBufferedToActiveResult = {
          chunksActivated: 0,
          messageTokensActivated: 0,
          observationTokensActivated: 0,
          messagesActivated: 0,
          activatedCycleIds: [],
          activatedMessageIds: [],
        };
        // A retired record is frozen: activation reports it and writes nothing.
        if (record.supersededBy) return { ...emptyResult, retired: true };

        // Activation always works on the stored list, so a chunk appended after the caller read
        // the record is never dropped. Caller-provided chunks only override token weights.
        let persistedChunks: BufferedObservationChunk[] = [];
        if (record.bufferedObservationChunks) {
          try {
            const parsed =
              typeof record.bufferedObservationChunks === 'string'
                ? JSON.parse(record.bufferedObservationChunks)
                : record.bufferedObservationChunks;
            persistedChunks = Array.isArray(parsed) ? parsed : [];
          } catch {
            persistedChunks = [];
          }
        }
        const refreshedWeights = new Map(
          (Array.isArray(input.bufferedChunks) ? input.bufferedChunks : []).map(c => [c.id, c.messageTokens]),
        );
        const chunks = persistedChunks.map(c =>
          refreshedWeights.has(c.id) ? { ...c, messageTokens: refreshedWeights.get(c.id)! } : c,
        );

        if (chunks.length === 0) {
          return emptyResult;
        }

        // Calculate target message tokens to activate based on new formula:
        // retentionFloor = threshold * (1 - ratio) represents tokens to keep as raw messages
        // targetMessageTokens = max(0, currentPending - retentionFloor) represents tokens to activate
        const retentionFloor = input.messageTokensThreshold * (1 - input.activationRatio);
        const targetMessageTokens = Math.max(0, input.currentPendingTokens - retentionFloor);

        // Find the closest chunk boundary to the target, biased over (prefer removing
        // slightly more than the target so remaining context lands at or below retentionFloor).
        // Track both best-over and best-under boundaries so we can fall back to under
        // if the over boundary would overshoot by too much.
        let cumulativeMessageTokens = 0;
        let chunksToActivate = 0;
        let bestOverBoundary = 0;
        let bestOverTokens = 0;
        let bestUnderBoundary = 0;
        let bestUnderTokens = 0;

        for (let i = 0; i < chunks.length; i++) {
          cumulativeMessageTokens += chunks[i]!.messageTokens ?? 0;
          const boundary = i + 1;

          if (cumulativeMessageTokens >= targetMessageTokens) {
            // Over or equal — track the closest (lowest) over boundary
            if (bestOverBoundary === 0 || cumulativeMessageTokens < bestOverTokens) {
              bestOverBoundary = boundary;
              bestOverTokens = cumulativeMessageTokens;
            }
          } else if (cumulativeMessageTokens > bestUnderTokens) {
            // Under — track the closest (highest) under boundary

            bestUnderBoundary = boundary;
            bestUnderTokens = cumulativeMessageTokens;
          }
        }

        // Safeguard: if the over boundary would eat into more than 95% of the
        // retention floor, fall back to the best under boundary instead.
        // This prevents edge cases where a large chunk overshoots dramatically.
        // When forceMaxActivation is set (above blockAfter), still prefer the over
        // boundary, but never if it would leave fewer than the smaller of 1000
        // tokens or the retention floor remaining.
        const maxOvershoot = retentionFloor * 0.95;
        const overshoot = bestOverTokens - targetMessageTokens;
        const remainingAfterOver = input.currentPendingTokens - bestOverTokens;
        const remainingAfterUnder = input.currentPendingTokens - bestUnderTokens;
        // When activationRatio ≈ 1.0, retentionFloor is 0 and minRemaining becomes 0 — intentional for "activate everything" configs.
        const minRemaining = Math.min(1000, retentionFloor);

        if (input.forceMaxActivation && bestOverBoundary > 0 && remainingAfterOver >= minRemaining) {
          chunksToActivate = bestOverBoundary;
        } else if (bestOverBoundary > 0 && overshoot <= maxOvershoot && remainingAfterOver >= minRemaining) {
          chunksToActivate = bestOverBoundary;
        } else if (bestUnderBoundary > 0 && remainingAfterUnder >= minRemaining) {
          chunksToActivate = bestUnderBoundary;
        } else if (bestOverBoundary > 0) {
          // All boundaries are over and exceed the safeguard — still activate
          // the closest over boundary (better than nothing)
          chunksToActivate = bestOverBoundary;
        } else {
          chunksToActivate = 1;
        }

        // Split chunks
        const activatedChunks = chunks.slice(0, chunksToActivate);
        const remainingChunks = persistedChunks.slice(chunksToActivate);

        // Combine activated observations
        const activatedContent = activatedChunks.map(c => c.observations).join('\n\n');
        const activatedTokens = Math.round(activatedChunks.reduce((sum, c) => sum + c.tokenCount, 0));
        const activatedMessageTokens = Math.round(activatedChunks.reduce((sum, c) => sum + (c.messageTokens ?? 0), 0));
        const activatedMessageCount = activatedChunks.reduce((sum, c) => sum + c.messageIds.length, 0);
        const activatedCycleIds = activatedChunks.map(c => c.cycleId).filter((id): id is string => !!id);
        const activatedMessageIds = activatedChunks.flatMap(c => c.messageIds ?? []);

        // Derive lastObservedAt from the latest activated chunk, or use provided value
        const latestChunk = activatedChunks[activatedChunks.length - 1];
        const lastObservedAt =
          input.lastObservedAt ?? (latestChunk?.lastObservedAt ? new Date(latestChunk.lastObservedAt) : new Date());
        // The stored cursor never moves backward (a sync observation may already be past this chunk).
        const lastObservedAtStr = maxObservationCursor(record.lastObservedAtZ, lastObservedAt)!.toISOString();

        // NOTE: We intentionally do NOT add message IDs to observedMessageIds during buffered activation.
        // Buffered chunks represent observations of messages as they were at buffering time.
        // With streaming, messages grow after buffering, so we rely on lastObservedAt for filtering.
        // New content after lastObservedAt will be picked up in subsequent observations.

        // Atomic conditional update — the WHERE clause ensures chunks haven't already
        // been swapped by a concurrent run. If another run cleared the chunks first,
        // this UPDATE matches 0 rows and we return early with chunksActivated: 0.
        // Include message boundary delimiter for cache stability.
        const boundary = `\n\n--- message boundary (${lastObservedAt.toISOString()}) ---\n\n`;
        const updateResult = await t.query(
          `UPDATE ${tableName} SET
          "activeObservations" = CASE
            WHEN "activeObservations" IS NOT NULL AND "activeObservations" != ''
            THEN "activeObservations" || $10 || $1
            ELSE $1
          END,
          "observationTokenCount" = COALESCE("observationTokenCount", 0) + $2,
          "pendingMessageTokens" = GREATEST(0, COALESCE("pendingMessageTokens", 0) - $3),
          "bufferedObservationChunks" = $4,
          "lastObservedAt" = $5,
          "lastObservedAtZ" = $6,
          "updatedAt" = $7,
          "updatedAtZ" = $8
        WHERE id = $9
          AND "supersededBy" IS NULL
          AND "bufferedObservationChunks" IS NOT NULL
          AND "bufferedObservationChunks"::text != '[]'`,
          [
            activatedContent,
            activatedTokens,
            activatedMessageTokens,
            remainingChunks.length > 0 ? toPgJson(remainingChunks) : null,
            lastObservedAtStr,
            lastObservedAtStr,
            nowStr,
            nowStr,
            input.id,
            boundary,
          ],
        );

        if (updateResult.rowCount === 0) {
          return emptyResult;
        }

        // Use hints from the most recent activated chunk only — stale hints from older chunks are discarded
        const latestChunkHints = activatedChunks[activatedChunks.length - 1];

        return {
          chunksActivated: activatedChunks.length,
          messageTokensActivated: activatedMessageTokens,
          observationTokensActivated: activatedTokens,
          messagesActivated: activatedMessageCount,
          activatedCycleIds,
          activatedMessageIds,
          observations: activatedContent,
          perChunk: activatedChunks.map(c => ({
            cycleId: c.cycleId ?? '',
            messageTokens: c.messageTokens ?? 0,
            observationTokens: c.tokenCount,
            messageCount: c.messageIds.length,
            observations: c.observations,
          })),
          suggestedContinuation: latestChunkHints?.suggestedContinuation ?? undefined,
          currentTask: latestChunkHints?.currentTask ?? undefined,
        };
      });
    } catch (error) {
      if (error instanceof MastraError || isRunFenceConflictError(error)) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'SWAP_BUFFERED_TO_ACTIVE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: input.id },
        },
        error,
      );
    }
  }

  async updateBufferedReflection(input: UpdateBufferedReflectionInput): Promise<void> {
    try {
      const tableName = getTableName({
        indexName: OM_TABLE,
        schemaName: getSchemaName(this.#schema),
      });
      const nowStr = new Date().toISOString();

      // Append reflection to existing buffered content
      const result = await this.#fenced(undefined, 'updateBufferedReflection', q =>
        q.query(
          `UPDATE ${tableName} SET
          "bufferedReflection" = CASE 
            WHEN "bufferedReflection" IS NOT NULL AND "bufferedReflection" != '' 
            THEN "bufferedReflection" || E'\\n\\n' || $1
            ELSE $1
          END,
          "bufferedReflectionTokens" = COALESCE("bufferedReflectionTokens", 0) + $2,
          "bufferedReflectionInputTokens" = COALESCE("bufferedReflectionInputTokens", 0) + $3,
          "reflectedObservationLineCount" = $4,
          "updatedAt" = $5,
          "updatedAtZ" = $6
        WHERE id = $7`,
          [
            input.reflection,
            Math.round(input.tokenCount),
            Math.round(input.inputTokenCount),
            input.reflectedObservationLineCount,
            nowStr,
            nowStr,
            input.id,
          ],
        ),
      );

      if (result.rowCount === 0) {
        throw new MastraError({
          id: createStorageErrorId('PG', 'UPDATE_BUFFERED_REFLECTION', 'NOT_FOUND'),
          text: `Observational memory record not found: ${input.id}`,
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: input.id },
        });
      }
    } catch (error) {
      if (error instanceof MastraError || isRunFenceConflictError(error)) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'UPDATE_BUFFERED_REFLECTION', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: input.id },
        },
        error,
      );
    }
  }

  async swapBufferedReflectionToActive(input: SwapBufferedReflectionToActiveInput): Promise<ObservationalMemoryRecord> {
    try {
      const { currentRecord } = input;
      const tableName = this.#omTableName();
      const lookupKey = this.getOMKey(currentRecord.threadId, currentRecord.resourceId);

      return await this.#withOMLookupKeyLock(
        tableName,
        lookupKey,
        async t => {
          const row = await this.#lockOMRow(t, tableName, currentRecord.id);
          if (!row) return currentRecord;
          // A retired snapshot creates nothing; the caller adopts the head.
          if (row.supersededBy) return this.parseOMRow(await this.#resolveLiveOMRow(t, tableName, row));
          const stored = this.parseOMRow(row);

          const bufferedReflection = stored.bufferedReflection || '';
          if (!bufferedReflection) {
            throw new MastraError({
              id: createStorageErrorId('PG', 'SWAP_BUFFERED_REFLECTION_TO_ACTIVE', 'NO_CONTENT'),
              text: 'No buffered reflection to swap',
              domain: ErrorDomain.STORAGE,
              category: ErrorCategory.USER,
              details: { id: currentRecord.id },
            });
          }
          // Only appends may have happened since the caller's snapshot; a rewrite invalidates the
          // reflected line count.
          if (!isAppendOnlySince(stored.activeObservations, currentRecord.activeObservations)) {
            return stored;
          }
          // The swap must consume the buffer and reflected line count the caller read; another
          // writer may have extended both since, which the activated text alone cannot reveal.
          if (!isBufferedReflectionUnchangedSince(stored, currentRecord)) {
            return stored;
          }

          // Split current activeObservations by the recorded boundary.
          // Lines 0..reflectedLineCount were reflected on → replaced by bufferedReflection.
          // Lines after reflectedLineCount were added after reflection started → kept as-is.
          const reflectedLineCount = stored.reflectedObservationLineCount ?? 0;
          const unreflectedContent = (stored.activeObservations || '')
            .split('\n')
            .slice(reflectedLineCount)
            .join('\n')
            .trim();
          const newObservations = unreflectedContent
            ? `${bufferedReflection}\n\n${unreflectedContent}`
            : bufferedReflection;
          // tokenCount is computed by the processor from its snapshot; add tokens appended since.
          const tokenCount =
            input.tokenCount +
            Math.max(0, (stored.observationTokenCount ?? 0) - (currentRecord.observationTokenCount ?? 0));

          const newRecord = await this.#rollOverOMRow(
            t,
            tableName,
            stored.id,
            newObservations,
            tokenCount,
            input.newRecordId,
          );

          // Clear buffered reflection state on the retired record.
          const nowStr = new Date().toISOString();
          await t.none(
            `UPDATE ${tableName} SET
            "bufferedReflection" = NULL,
            "bufferedReflectionTokens" = NULL,
            "bufferedReflectionInputTokens" = NULL,
            "reflectedObservationLineCount" = NULL,
            "updatedAt" = $1,
            "updatedAtZ" = $2
          WHERE id = $3`,
            [nowStr, nowStr, stored.id],
          );
          return withBufferedReflectionVerified(newRecord, currentRecord);
        },
        'swapBufferedReflectionToActive',
      );
    } catch (error) {
      if (error instanceof MastraError || isRunFenceConflictError(error)) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'SWAP_BUFFERED_REFLECTION_TO_ACTIVE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: input.currentRecord.id },
        },
        error,
      );
    }
  }
}
