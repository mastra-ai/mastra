import { createHash } from 'node:crypto';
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
import type { MastraDBMessage, MastraMessageContentV2 } from '@mastra/core/agent';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { StorageThreadType } from '@mastra/core/memory';
import {
  MemoryStorage,
  OBSERVATIONAL_MEMORY_TABLE_SCHEMA,
  RunFenceConflictError,
  RUN_FENCING_TABLE_SCHEMAS,
  TABLE_MEMORY_RUN_FENCES,
  TABLE_MESSAGES,
  TABLE_RESOURCES,
  TABLE_THREADS,
  TABLE_SCHEMAS,
  QUEUE_THREAD_PREFIX,
  assertNotQueueThreadId,
  calculatePagination,
  isQueueThreadId,
  matchesRunFence,
  normalizePerPage,
  pendingQueueThreadId,
  queuedQueueThreadId,
  takenQueueThreadId,
  resolveRunFence,
  validateStorageMetadataFilter,
  createStorageErrorId,
  isRunFenceConflictError,
  executeRetentionPrune,
  resolveRetentionTargets,
  retentionCutoffMs,
} from '@mastra/core/storage';
import type {
  BufferedObservationChunk,
  CreateIndexOptions,
  CreateObservationalMemoryInput,
  CreateReflectionGenerationInput,
  ObservationalMemoryHistoryOptions,
  ObservationalMemoryRecord,
  PaginationArgs,
  PaginationInfo,
  PendingSignalEnqueueResult,
  RunFence,
  StorageCloneThreadInput,
  StorageCloneThreadOutput,
  StorageListMessagesByResourceIdInput,
  StorageListMessagesInput,
  StorageListMessagesOutput,
  StorageListThreadsInput,
  StorageListThreadsOutput,
  StorageMetadataFilter,
  StorageResourceType,
  SwapBufferedReflectionToActiveInput,
  SwapBufferedToActiveInput,
  SwapBufferedToActiveResult,
  TABLE_NAMES,
  ThreadCloneMetadata,
  ThreadSortOptions,
  TryAdmitSignalRunArgs,
  TryAdmitSignalRunResult,
  UpdateActiveObservationsInput,
  UpdateBufferedObservationsInput,
  UpdateBufferedReflectionInput,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
} from '@mastra/core/storage';
import type { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { assertRunFence, claimTransaction, DB_NOW_MS, inTransaction, withRunFence } from '../../db/run-fencing';
import type { Queryable } from '../../db/run-fencing';
import { indexKey } from '../../db/schema-snapshot';
import type { StoreOperationsMySQL } from '../operations';
import { generateTableSQL, generateIndexSQL } from '../operations';
import {
  formatTableName,
  parseDateTime,
  prepareInsertOnlyStatement,
  prepareStatement,
  prepareUpdateStatement,
  quoteIdentifier,
  transformToSqlValue,
} from '../utils';

const OM_TABLE = 'mastra_observational_memory' as const;
const OM_TABLE_QUOTED = quoteIdentifier(OM_TABLE, 'table name');
const RUN_FENCES_TABLE = formatTableName(TABLE_MEMORY_RUN_FENCES as TABLE_NAMES);
const RUN_ID = quoteIdentifier('runId', 'column name');
const OWNER_ID = quoteIdentifier('ownerId', 'column name');
const RETIRED_AT = quoteIdentifier('retiredAt', 'column name');
const THREADS = formatTableName(TABLE_THREADS);
const MESSAGES = formatTableName(TABLE_MESSAGES);
const SIGNAL_RUN_COLUMN_SQL = `ALTER TABLE ${THREADS} ADD COLUMN signalRunId VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL`;

/** Canonical head order: newest generation, then earliest createdAt, then lowest id. */
const OM_HEAD_ORDER = `${quoteIdentifier('generationCount', 'column name')} DESC, ${quoteIdentifier('createdAt', 'column name')} ASC, ${quoteIdentifier('id', 'column name')} ASC`;
/** Max `supersededBy` hops when redirecting a write aimed at a retired record. */
const OM_MAX_HEAD_HOPS = 3;
/** Attempts for an OM transaction that hits a deadlock or lock-wait timeout. */
const OM_MAX_TRANSACTION_ATTEMPTS = 3;
/** How long initialization waits for the per-key `GET_LOCK` before failing. */
const OM_INIT_LOCK_TIMEOUT_SECONDS = 30;

/** ER_LOCK_DEADLOCK (1213) or ER_LOCK_WAIT_TIMEOUT (1205): the transaction was rolled back and can be retried. */
function isRetryableLockError(error: unknown): boolean {
  const errno = (error as { errno?: number } | null)?.errno;
  return errno === 1213 || errno === 1205;
}

function emitValidationError(message: string): MastraError {
  return new MastraError({
    id: 'MYSQL_MEMORY_VALIDATION_ERROR',
    domain: ErrorDomain.STORAGE,
    category: ErrorCategory.USER,
    text: message,
  });
}

/**
 * The columns' collation ignores case, so a thread named like another thread's queue but in upper
 * case would match its queued signals. Reads and writes by thread or by queue add this byte-wise test.
 */
const QUEUED = `thread_id COLLATE utf8mb4_0900_bin LIKE '${QUEUE_THREAD_PREFIX}%'`;
const NOT_QUEUED = `NOT (${QUEUED})`;
/** The test for rows of the same kind as `threadId`: a queue's signals or a thread's messages. */
const sameKindAs = (threadId: string) => (isQueueThreadId(threadId) ? QUEUED : NOT_QUEUED);

/** Ids per `IN (...)` list, keeping each prepared statement small. */
const ID_BATCH_SIZE = 500;

/** Runs `statement` once per batch of `ids`, with a placeholder list for the batch. */
async function forIdBatches(ids: string[], statement: (placeholders: string, batch: string[]) => Promise<unknown>) {
  for (let start = 0; start < ids.length; start += ID_BATCH_SIZE) {
    const batch = ids.slice(start, start + ID_BATCH_SIZE);
    await statement(batch.map(() => '?').join(', '), batch);
  }
}

/** Code unit order, which every writer locks rows in. */
function byId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Rolls an admission back and carries what it answers, so a raised predecessor fence is undone too. */
class SignalRunAdmissionRollback extends Error {
  constructor(readonly answer: TryAdmitSignalRunResult) {
    super('signal run admission rolled back');
  }
}

function omCol(name: string): string {
  return quoteIdentifier(name, 'column name');
}

function rethrowOrWrapOM(error: unknown, id: string, operation: string, details?: Record<string, any>): never {
  if (error instanceof MastraError) {
    throw error;
  }
  throw new MastraError(
    {
      id: createStorageErrorId('MYSQL', operation, 'FAILED'),
      domain: ErrorDomain.STORAGE,
      category: ErrorCategory.THIRD_PARTY,
      details: details ?? { id },
    },
    error,
  );
}

function throwOMNotFound(id: string, operation: string, details?: Record<string, any>): never {
  throw new MastraError({
    id: createStorageErrorId('MYSQL', operation, 'NOT_FOUND'),
    text: `Observational memory record not found: ${id}`,
    domain: ErrorDomain.STORAGE,
    category: ErrorCategory.THIRD_PARTY,
    details: details ?? { id },
  });
}

function parseMySQLBool(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

function parseJSONColumn<T>(value: unknown): T | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') return JSON.parse(value) as T;
  return value as T;
}

function parseBufferedChunks(raw: unknown): BufferedObservationChunk[] {
  if (!raw) return [];
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

interface ThreadRow {
  id: string;
  resourceId: string;
  title: string;
  metadata: string | Record<string, unknown> | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

interface MessageRow {
  id: string;
  thread_id: string;
  content: string | Record<string, unknown>;
  role: MastraDBMessage['role'];
  type: string | null;
  createdAt: Date | string;
  resourceId: string | null;
}

interface ResourceRow {
  id: string;
  workingMemory: string | null;
  metadata: string | Record<string, unknown> | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

function parseJSON<T>(value: T | string | null | undefined): T | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return value as T;
  if (typeof value !== 'string') return null;
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

function addMySQLMessageMetadataFilter(
  conditions: string[],
  params: any[],
  metadataFilter: StorageMetadataFilter | undefined,
): void {
  if (!metadataFilter) return;

  for (const [key, value] of Object.entries(metadataFilter)) {
    const path = `$.metadata.${key}`;
    conditions.push(`JSON_VALID(${quoteIdentifier('content', 'column name')})`);
    conditions.push(`JSON_CONTAINS_PATH(${quoteIdentifier('content', 'column name')}, 'one', ?)`);
    params.push(path);
    if (value === null) {
      conditions.push(`JSON_TYPE(JSON_EXTRACT(${quoteIdentifier('content', 'column name')}, ?)) = 'NULL'`);
      params.push(path);
    } else {
      conditions.push(`JSON_EXTRACT(${quoteIdentifier('content', 'column name')}, ?) = CAST(? AS JSON)`);
      params.push(path, JSON.stringify(value));
    }
  }
}

export class MemoryMySQL extends MemoryStorage {
  override readonly supportsPartialThreadUpdate = true;
  override readonly supportsAtomicWorkingMemoryMerge = true;
  override readonly supportsPendingSignals = true;
  readonly supportsObservationalMemory = true;
  readonly supportsObservationalMemoryHistorySearch = true;

  private pool: Pool;
  private operations: StoreOperationsMySQL;
  #skipDefaultIndexes?: boolean;
  #indexes?: CreateIndexOptions[];

  static readonly MANAGED_TABLES = [TABLE_THREADS, TABLE_MESSAGES, TABLE_RESOURCES] as const;

  /**
   * Tables `prune()` can clean up. Run fences anchor on `retiredAt` (epoch ms), which stays NULL until the
   * execution holding the fence settles, so a running execution's fence is
   * never pruned.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    messages: { table: TABLE_MESSAGES, column: 'createdAt', indexed: true },
    resources: { table: TABLE_RESOURCES, column: 'createdAt', indexed: true },
    threads: { table: TABLE_THREADS, column: 'createdAt', indexed: true },
    runFences: { table: TABLE_MEMORY_RUN_FENCES, column: 'retiredAt', indexed: false, anchorType: 'epoch-ms' },
  };

  constructor({
    pool,
    operations,
    skipDefaultIndexes,
    indexes,
  }: {
    pool: Pool;
    operations: StoreOperationsMySQL;
    skipDefaultIndexes?: boolean;
    indexes?: CreateIndexOptions[];
  }) {
    super();
    this.pool = pool;
    this.operations = operations;
    this.#skipDefaultIndexes = skipDefaultIndexes;
    this.#indexes = indexes?.filter(idx => (MemoryMySQL.MANAGED_TABLES as readonly string[]).includes(idx.table));
  }

  override supportsRunFencing(): boolean {
    return true;
  }

  /** Raises a fence inside the caller's transaction, which must repeat when it loses the first insert to another. */
  async #raiseFence(q: Queryable, fence: RunFence): Promise<boolean> {
    const [rows] = await q.execute<RowDataPacket[]>(
      `SELECT generation, ${OWNER_ID} AS ownerId FROM ${RUN_FENCES_TABLE} WHERE ${RUN_ID} = ? FOR UPDATE`,
      [fence.runId],
    );
    const row = rows[0];
    if (!row) {
      await q.execute(`INSERT INTO ${RUN_FENCES_TABLE} (${RUN_ID}, generation, ${OWNER_ID}) VALUES (?, ?, ?)`, [
        fence.runId,
        fence.generation,
        fence.ownerId,
      ]);
      return true;
    }
    const generation = Number(row.generation);
    const raises = generation < fence.generation;
    const reaffirms = generation === fence.generation && String(row.ownerId) === fence.ownerId;
    if (!raises && !reaffirms) return false;
    // Every write un-retires the fence.
    await q.execute(
      `UPDATE ${RUN_FENCES_TABLE} SET generation = ?, ${OWNER_ID} = ?, ${RETIRED_AT} = NULL WHERE ${RUN_ID} = ?`,
      [fence.generation, fence.ownerId, fence.runId],
    );
    return true;
  }

  override async raiseRunFence(fence: RunFence): Promise<boolean> {
    try {
      return await claimTransaction(this.pool, connection => this.#raiseFence(connection, fence));
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MYSQL', 'RAISE_RUN_FENCE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runId: fence.runId },
        },
        error,
      );
    }
  }

  override async retireRunFence(fence: RunFence): Promise<boolean> {
    try {
      return await inTransaction(this.pool, async connection => {
        const [rows] = await connection.execute<RowDataPacket[]>(
          `SELECT generation, ${OWNER_ID} AS ownerId FROM ${RUN_FENCES_TABLE} WHERE ${RUN_ID} = ? FOR UPDATE`,
          [fence.runId],
        );
        const row = rows[0];
        if (!row || Number(row.generation) !== fence.generation || String(row.ownerId) !== fence.ownerId) {
          return false;
        }
        await connection.execute(`UPDATE ${RUN_FENCES_TABLE} SET ${RETIRED_AT} = ${DB_NOW_MS} WHERE ${RUN_ID} = ?`, [
          fence.runId,
        ]);
        return true;
      });
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MYSQL', 'RETIRE_RUN_FENCE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runId: fence.runId },
        },
        error,
      );
    }
  }

  /** Runs `write` behind its own fence, otherwise the one in scope for this store. */
  #fenced<T>(fence: RunFence | undefined, operation: string, write: (q: Queryable) => Promise<T>): Promise<T> {
    return withRunFence(this.pool, RUN_FENCES_TABLE, resolveRunFence(this, fence), operation, write);
  }

  /** The fence check for a write that already runs in its own transaction. */
  async #assertFence(connection: PoolConnection, fence: RunFence | undefined, operation: string): Promise<void> {
    const resolved = resolveRunFence(this, fence);
    if (resolved) await assertRunFence(connection, RUN_FENCES_TABLE, resolved, operation);
  }

  /** The column is not in core's shared schema, and compares run ids byte by byte. */
  async #addSignalRunColumn(): Promise<void> {
    if (await this.operations.hasColumn(TABLE_THREADS, 'signalRunId')) return;
    try {
      await this.pool.execute(SIGNAL_RUN_COLUMN_SQL);
    } catch (error) {
      // Just added by another process.
      if ((error as { code?: string }).code !== 'ER_DUP_FIELDNAME') throw error;
    }
    this.operations.getInitSchemaSnapshot()?.columns.get(TABLE_THREADS)?.add('signalrunid');
  }

  async init(): Promise<void> {
    await this.operations.createTable({ tableName: TABLE_THREADS, schema: TABLE_SCHEMAS[TABLE_THREADS] });
    await this.#addSignalRunColumn();
    await this.operations.createTable({ tableName: TABLE_MESSAGES, schema: TABLE_SCHEMAS[TABLE_MESSAGES] });
    await this.operations.createTable({ tableName: TABLE_RESOURCES, schema: TABLE_SCHEMAS[TABLE_RESOURCES] });
    await this.operations.createTable({
      tableName: TABLE_MEMORY_RUN_FENCES as TABLE_NAMES,
      schema: RUN_FENCING_TABLE_SCHEMAS[TABLE_MEMORY_RUN_FENCES],
    });

    // Static import — `await import('@mastra/core/storage')` deadlocks
    // `mastra build` output: bundlers rewrite the dynamic import to point at
    // the entry chunk that statically depends on this file, so the cycle never
    // resolves when storage initializes during module evaluation (#18298). The
    // peerDependency on `@mastra/core` is already `>=1.42.1` (the version that
    // introduced `OBSERVATIONAL_MEMORY_TABLE_SCHEMA`), so the older-core compat
    // the dynamic import was guarding against can no longer occur via npm
    // resolution.
    const omSchema = withObservationalMemoryLifecycleColumns(OBSERVATIONAL_MEMORY_TABLE_SCHEMA?.[OM_TABLE]);

    if (omSchema) {
      await this.operations.createTable({
        tableName: OM_TABLE as any,
        schema: omSchema,
      });
      await this.operations.alterTable({
        tableName: OM_TABLE as any,
        schema: omSchema,
        ifNotExists: [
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
          'supersededBy',
        ],
      });
    }

    // Add resourceId column for backwards compatibility
    await this.operations.alterTable({
      tableName: TABLE_MESSAGES,
      schema: TABLE_SCHEMAS[TABLE_MESSAGES],
      ifNotExists: ['resourceId'],
    });

    if (omSchema) {
      // Create index on lookupKey for efficient OM queries. Consult the
      // init-scoped snapshot (held by the operations domain) first so a warm
      // boot does not re-issue DDL that is doomed to fail; the errno-1061
      // swallow below stays as the concurrent-boot safety net.
      const snapshot = this.operations.getInitSchemaSnapshot();
      if (!snapshot?.indexes.has(indexKey(OM_TABLE, 'idx_om_lookup_key'))) {
        // MySQL does not support CREATE INDEX IF NOT EXISTS, so catch ER_DUP_KEYNAME (errno 1061)
        try {
          await this.pool.execute(
            `CREATE INDEX idx_om_lookup_key ON ${OM_TABLE_QUOTED} (${quoteIdentifier('lookupKey', 'column name')}(191))`,
          );
          snapshot?.indexes.add(indexKey(OM_TABLE, 'idx_om_lookup_key'));
        } catch (err: any) {
          if (err?.errno !== 1061) {
            throw err;
          }
        }
      }
    }

    if (omSchema) {
      await this.backfillSupersededBy();
    }

    await this.createDefaultIndexes();
    await this.createCustomIndexes();
  }

  static getDefaultIndexDefs(prefix: string = ''): CreateIndexOptions[] {
    return [
      {
        name: `${prefix}mastra_threads_resourceid_createdat_idx`,
        table: TABLE_THREADS,
        columns: ['resourceId', 'createdAt DESC'],
      },
      {
        name: `${prefix}mastra_messages_thread_id_createdat_idx`,
        table: TABLE_MESSAGES,
        columns: ['thread_id', 'createdAt DESC'],
      },
    ];
  }

  static getExportDDL(): string[] {
    const statements: string[] = [];

    for (const tableName of [TABLE_THREADS, TABLE_MESSAGES, TABLE_RESOURCES] as const) {
      statements.push(
        generateTableSQL({
          tableName,
          schema: TABLE_SCHEMAS[tableName],
        }),
      );
    }
    statements.push(
      `${SIGNAL_RUN_COLUMN_SQL};`,
      generateTableSQL({
        tableName: TABLE_MEMORY_RUN_FENCES as TABLE_NAMES,
        schema: RUN_FENCING_TABLE_SCHEMAS[TABLE_MEMORY_RUN_FENCES],
      }),
    );

    for (const idx of MemoryMySQL.getDefaultIndexDefs()) {
      statements.push(generateIndexSQL(idx));
    }

    return statements;
  }

  getDefaultIndexDefinitions(): CreateIndexOptions[] {
    return MemoryMySQL.getDefaultIndexDefs('');
  }

  async createDefaultIndexes(): Promise<void> {
    if (this.#skipDefaultIndexes) return;
    for (const indexDef of this.getDefaultIndexDefinitions()) {
      await this.operations.createIndex(indexDef);
    }
  }

  async createCustomIndexes(): Promise<void> {
    if (!this.#indexes || this.#indexes.length === 0) return;
    for (const indexDef of this.#indexes) {
      await this.operations.createIndex(indexDef);
    }
  }

  /**
   * Creates the createdAt index each pruned table needs so a bounded delete can find its rows
   * without a full scan. Built on the prune path, not init, so only deployments that set
   * retention pay for it. Best effort: a failure is logged and pruning proceeds.
   */
  private async ensureRetentionIndexes(policies: Record<string, TableRetentionPolicy>): Promise<void> {
    for (const [key, entry] of Object.entries(MemoryMySQL.retentionTables)) {
      if (!entry.indexed || !policies[key]) continue;
      try {
        await this.operations.createIndex({
          name: `mastra_${key}_retention_idx`,
          table: entry.table as TABLE_NAMES,
          columns: [entry.column],
        });
      } catch (error) {
        this.logger?.warn?.(`Failed to create retention index for ${entry.table}:`, error);
      }
    }
  }

  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    await this.ensureRetentionIndexes(policies);
    const targets = resolveRetentionTargets({
      policies,
      descriptor: MemoryMySQL.retentionTables,
      order: ['messages', 'resources', 'threads', 'runFences'],
    });
    return executeRetentionPrune({
      domain: 'memory',
      targets,
      options,
      // createdAt columns hold UTC DATETIME strings; run fences hold epoch ms.
      cutoffFor: (target, now) => {
        const cutoff = retentionCutoffMs(target.policy, now);
        return target.anchorType === 'epoch-ms' ? cutoff : (transformToSqlValue(new Date(cutoff)) as string);
      },
      deleteBatch: (target, cutoff, limit) =>
        this.operations.pruneBatch({ tableName: target.table as TABLE_NAMES, column: target.column, cutoff, limit }),
    });
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.pool.execute(`DELETE FROM ${formatTableName(TABLE_MESSAGES)}`);
    await this.pool.execute(`DELETE FROM ${formatTableName(TABLE_THREADS)}`);
    await this.pool.execute(`DELETE FROM ${formatTableName(TABLE_RESOURCES)}`);
    await this.pool.execute(`DELETE FROM ${RUN_FENCES_TABLE}`);
    try {
      await this.pool.execute(`DELETE FROM ${OM_TABLE_QUOTED}`);
    } catch (err: any) {
      // errno 1146 = ER_NO_SUCH_TABLE — table may not exist yet
      if (err?.errno !== 1146) {
        throw err;
      }
    }
  }

  private mapThread(row: ThreadRow): StorageThreadType {
    return {
      id: row.id,
      resourceId: row.resourceId,
      title: row.title,
      metadata: parseJSON<Record<string, unknown>>(row.metadata) ?? undefined,
      createdAt: parseDateTime(row.createdAt) ?? new Date(),
      updatedAt: parseDateTime(row.updatedAt) ?? new Date(),
    } satisfies StorageThreadType;
  }

  private mapResource(row: ResourceRow): StorageResourceType {
    return {
      id: row.id,
      workingMemory: row.workingMemory ?? undefined,
      metadata: parseJSON<Record<string, unknown>>(row.metadata) ?? undefined,
      createdAt: parseDateTime(row.createdAt) ?? new Date(),
      updatedAt: parseDateTime(row.updatedAt) ?? new Date(),
    };
  }

  private mapMessage(row: MessageRow): MastraDBMessage {
    const createdAt = parseDateTime(row.createdAt) ?? new Date();
    let content: MastraMessageContentV2;
    content = row.content as MastraMessageContentV2;
    if (typeof row.content === 'string') {
      try {
        content = JSON.parse(row.content) as MastraMessageContentV2;
      } catch {
        // Wrap legacy v1 string content into v2 shape
        content = {
          format: 2,
          parts: [{ type: 'text', text: row.content } as any],
          content: row.content,
        } as MastraMessageContentV2;
      }
    }

    const message: MastraDBMessage = {
      id: row.id,
      threadId: row.thread_id,
      resourceId: row.resourceId ?? undefined,
      role: row.role,
      content,
      createdAt,
    };

    if (row.type && row.type !== 'v2') {
      message.type = row.type;
    }

    return message;
  }

  /**
   * Loads a thread's messages in chronological order.
   *
   * @param threadId - Thread to read.
   * @param limit - Optional cap on the number of rows.
   * @param resourceId - When set, returns only the rows owned by that resource.
   */
  private async fetchMessagesForThread(threadId: string, limit?: number, resourceId?: string): Promise<MessageRow[]> {
    let resourceCondition = resourceId ? ` AND ${quoteIdentifier('resourceId', 'column name')} = ?` : '';
    // An include that names a queued row by id reads that row's own neighbors.
    resourceCondition += ` AND ${sameKindAs(threadId)}`;
    let sql = `SELECT id, thread_id, content, role, type, createdAt, resourceId FROM ${formatTableName(TABLE_MESSAGES)} WHERE ${quoteIdentifier('thread_id', 'column name')} = ?${resourceCondition} ORDER BY ${quoteIdentifier('createdAt', 'column name')} ASC`;
    const params: any[] = resourceId ? [threadId, resourceId] : [threadId];
    if (limit && limit > 0) {
      sql += ` LIMIT ?`;
      params.push(limit);
    }
    const [rows] = await this.pool.execute<RowDataPacket[]>(sql, params);
    return rows as unknown as MessageRow[];
  }

  /**
   * Fetches included messages by ID, discovering their thread automatically.
   * This handles cross-thread includes where the include item doesn't specify a threadId.
   *
   * @param include - Message ids to pin, each with an optional before/after window.
   * @param resourceId - When set, restricts both the pinned messages and their context
   * to that resource so an id from another resource returns nothing.
   */
  private async _getIncludedMessages({
    include,
    resourceId,
  }: {
    include: StorageListMessagesInput['include'];
    resourceId?: string;
  }): Promise<MessageRow[] | null> {
    if (!include || include.length === 0) return null;

    const tableName = formatTableName(TABLE_MESSAGES);
    const selectColumns = `id, thread_id, content, role, type, createdAt, resourceId`;
    const resourceCondition = resourceId ? ` AND m.${quoteIdentifier('resourceId', 'column name')} = ?` : '';

    // Phase 1: Batch-fetch metadata for all target messages
    const targetIds = include.map(inc => inc.id).filter(Boolean);
    if (targetIds.length === 0) return null;

    const idPlaceholders = targetIds.map(() => '?').join(', ');
    const [targetRows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, thread_id, createdAt FROM ${tableName} WHERE id IN (${idPlaceholders})${
        resourceId ? ` AND ${quoteIdentifier('resourceId', 'column name')} = ?` : ''
      }`,
      resourceId ? [...targetIds, resourceId] : targetIds,
    );

    if (!targetRows || targetRows.length === 0) return null;

    const targetMap = new Map(targetRows.map(r => [r.id, { threadId: r.thread_id, createdAt: r.createdAt }]));

    // Phase 2: Build UNION queries for each include item
    const unionQueries: string[] = [];
    const params: any[] = [];

    for (const inc of include) {
      const { id, withPreviousMessages = 0, withNextMessages = 0 } = inc;
      const target = targetMap.get(id);
      if (!target) continue;

      // Validate LIMIT values are safe integers
      const prevLimit = Math.max(0, Math.floor(withPreviousMessages + 1));
      const nextLimit = Math.max(0, Math.floor(withNextMessages));

      // Fetch the target message plus previous messages
      unionQueries.push(`(
        SELECT ${selectColumns}
        FROM ${tableName} m
        WHERE m.thread_id = ?
          AND m.createdAt <= ?${resourceCondition} AND ${sameKindAs(target.threadId)}
        ORDER BY m.createdAt DESC, m.id DESC
        LIMIT ${prevLimit}
      )`);
      params.push(target.threadId, target.createdAt);
      if (resourceId) params.push(resourceId);

      // Fetch messages after the target (only if requested)
      if (nextLimit > 0) {
        unionQueries.push(`(
          SELECT ${selectColumns}
          FROM ${tableName} m
          WHERE m.thread_id = ?
            AND m.createdAt > ?${resourceCondition} AND ${sameKindAs(target.threadId)}
          ORDER BY m.createdAt ASC, m.id ASC
          LIMIT ${nextLimit}
        )`);
        params.push(target.threadId, target.createdAt);
        if (resourceId) params.push(resourceId);
      }
    }

    if (unionQueries.length === 0) return null;

    // Combine queries with UNION ALL and sort
    const finalQuery = `SELECT * FROM (${unionQueries.join(' UNION ALL ')}) AS combined ORDER BY createdAt ASC, id ASC`;
    const [rows] = await this.pool.execute<RowDataPacket[]>(finalQuery, params);

    return rows as unknown as MessageRow[];
  }

  /**
   * Resolves include items against loaded threads, adding each pinned message and its
   * before/after window.
   *
   * @param threadId - Thread used when an include item names no thread of its own.
   * @param include - Message ids to pin, each with an optional before/after window.
   * @param messagesByThread - Cache of thread snapshots, reused and filled as threads load.
   * @param resourceId - When set, restricts both the pinned messages and their context
   * to that resource so an id from another resource returns nothing.
   */
  private async collectIncludeMessages({
    threadId,
    include,
    messagesByThread,
    resourceId,
  }: {
    threadId: string;
    include?: StorageListMessagesInput['include'];
    messagesByThread: Map<string, MastraDBMessage[]>;
    resourceId?: string;
  }): Promise<MastraDBMessage[]> {
    if (!include?.length) return [];

    const includeMessages: MastraDBMessage[] = [];
    const seenIds = new Set<string>();
    const unresolvedIds = include.filter(inc => !inc.threadId).map(inc => inc.id);
    const resolvedThreadIds = new Map<string, string>();

    if (unresolvedIds.length > 0) {
      const placeholders = unresolvedIds.map(() => '?').join(', ');
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT id, thread_id FROM ${formatTableName(TABLE_MESSAGES)} WHERE id IN (${placeholders})${
          resourceId ? ` AND ${quoteIdentifier('resourceId', 'column name')} = ?` : ''
        }`,
        resourceId ? [...unresolvedIds, resourceId] : unresolvedIds,
      );
      for (const row of rows) {
        resolvedThreadIds.set(row.id, row.thread_id);
      }
    }

    for (const inc of include) {
      const targetThreadId = inc.threadId ?? resolvedThreadIds.get(inc.id) ?? threadId;

      let threadMessages = messagesByThread.get(targetThreadId);
      if (!threadMessages) {
        const rows = await this.fetchMessagesForThread(targetThreadId, undefined, resourceId);
        threadMessages = rows.map(row => this.mapMessage(row));
        messagesByThread.set(targetThreadId, threadMessages);
      }

      // If the current cached set might be partial (e.g., paginated main thread), reload full thread
      const needsContext =
        !threadMessages.some(message => message.id === inc.id) ||
        (inc.withPreviousMessages ?? 0) > 0 ||
        (inc.withNextMessages ?? 0) > 0 ||
        threadMessages.length < (inc.withNextMessages ?? 0) + (inc.withPreviousMessages ?? 0) + 1;
      if (needsContext) {
        const rows = await this.fetchMessagesForThread(targetThreadId, undefined, resourceId);
        threadMessages = rows.map(row => this.mapMessage(row));
        messagesByThread.set(targetThreadId, threadMessages);
      }

      const targetIndex = threadMessages.findIndex(msg => msg.id === inc.id);
      if (targetIndex === -1) continue;

      // Add the target message itself if not already included
      if (!seenIds.has(inc.id)) {
        seenIds.add(inc.id);
        includeMessages.push(threadMessages[targetIndex]!);
      }

      // Add previous messages
      if (inc.withPreviousMessages) {
        const start = Math.max(0, targetIndex - inc.withPreviousMessages);
        for (let i = start; i < targetIndex; i++) {
          const message = threadMessages[i]!;
          if (!seenIds.has(message.id)) {
            seenIds.add(message.id);
            includeMessages.push(message);
          }
        }
      }

      // Add next messages
      if (inc.withNextMessages) {
        const end = Math.min(threadMessages.length, targetIndex + inc.withNextMessages + 1);
        for (let i = targetIndex + 1; i < end; i++) {
          const message = threadMessages[i]!;
          if (!seenIds.has(message.id)) {
            seenIds.add(message.id);
            includeMessages.push(message);
          }
        }
      }
    }

    return includeMessages;
  }

  /** Inserts the thread, or updates the stored one while it belongs to the same resource. */
  private async upsertThread(q: Queryable, thread: StorageThreadType): Promise<void> {
    const statement = prepareInsertOnlyStatement({
      tableName: TABLE_THREADS,
      record: {
        id: thread.id,
        resourceId: thread.resourceId,
        title: thread.title,
        metadata: thread.metadata ? JSON.stringify(thread.metadata) : null,
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt,
      },
    });
    // The columns' collation ignores case, so the owner is compared byte by byte.
    const updates = ['title', 'metadata', 'updatedAt'].map(name => {
      const column = quoteIdentifier(name, 'column name');
      return `${column} = IF(resourceId COLLATE utf8mb4_0900_bin = VALUES(resourceId), VALUES(${column}), ${column})`;
    });
    await q.execute(`${statement.sql} ON DUPLICATE KEY UPDATE ${updates.join(', ')}`, statement.args);
  }

  async #readThread(
    q: Queryable,
    threadId: string,
    resourceId?: string,
    forUpdate = false,
  ): Promise<StorageThreadType | null> {
    let sql = `SELECT * FROM ${formatTableName(TABLE_THREADS)} WHERE ${quoteIdentifier('id', 'column name')} = ?`;
    const params: any[] = [threadId];

    if (resourceId !== undefined) {
      sql += ` AND ${quoteIdentifier('resourceId', 'column name')} = ?`;
      params.push(resourceId);
    }
    if (forUpdate) sql += ' FOR UPDATE';

    const [rows] = await q.execute<RowDataPacket[]>(sql, params);
    const row = rows[0];
    return row ? this.mapThread(row as ThreadRow) : null;
  }

  async getThreadById({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId?: string;
  }): Promise<StorageThreadType | null> {
    try {
      return await this.#readThread(this.pool, threadId, resourceId);
    } catch (error) {
      throw new MastraError(
        {
          id: 'MYSQL_MEMORY_GET_THREAD_BY_ID_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId, ...(resourceId !== undefined && { resourceId }) },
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
    try {
      return await inTransaction(this.pool, async connection => {
        // Lock the thread row for the duration of the transaction. Concurrent transfers of the
        // same thread block here until this transaction commits, so they cannot interleave.
        const [rows] = await connection.execute<RowDataPacket[]>(
          `SELECT * FROM ${formatTableName(TABLE_THREADS)} WHERE ${quoteIdentifier('id', 'column name')} = ? FOR UPDATE`,
          [threadId],
        );
        const row = rows[0];
        if (!row) {
          throw new MastraError({
            id: createStorageErrorId('MYSQL', 'UPDATE_THREAD_RESOURCE_ID', 'NOT_FOUND'),
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.USER,
            text: `Thread "${threadId}" not found`,
            details: { threadId },
          });
        }

        const thread = this.mapThread(row as ThreadRow);

        if (thread.resourceId === resourceId) return thread;

        const updatedAt = new Date();
        await connection.execute(
          `UPDATE ${formatTableName(TABLE_THREADS)} SET ${quoteIdentifier('resourceId', 'column name')} = ?, ${quoteIdentifier('updatedAt', 'column name')} = ? WHERE ${quoteIdentifier('id', 'column name')} = ?`,
          [resourceId, transformToSqlValue(updatedAt), threadId],
        );
        await connection.execute(
          `UPDATE ${formatTableName(TABLE_MESSAGES)} SET ${quoteIdentifier('resourceId', 'column name')} = ? WHERE ${quoteIdentifier('thread_id', 'column name')} = ? AND ${NOT_QUEUED}`,
          [resourceId, threadId],
        );
        return { ...thread, resourceId, updatedAt };
      });
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('MYSQL', 'UPDATE_THREAD_RESOURCE_ID', 'FAILED'),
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
    const { field, direction } = this.parseOrderBy(orderBy, 'DESC');
    const perPageNormalized = normalizePerPage(perPageInput, 100);
    const { offset, perPage } = calculatePagination(page, perPageInput, perPageNormalized);

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter?.resourceId) {
      conditions.push(`${quoteIdentifier('resourceId', 'column name')} = ?`);
      params.push(filter.resourceId);
    }

    if (filter?.metadata && Object.keys(filter.metadata).length > 0) {
      for (const [key, value] of Object.entries(filter.metadata)) {
        conditions.push(`JSON_EXTRACT(\`metadata\`, ?) = CAST(? AS JSON)`);
        params.push(`$.${key}`, JSON.stringify(value));
      }
    }

    const whereClause =
      conditions.length > 0 ? { sql: ` WHERE ${conditions.join(' AND ')}`, args: params } : { sql: '', args: [] };

    try {
      const total = await this.operations.loadTotalCount({ tableName: TABLE_THREADS, whereClause });
      if (total === 0) {
        return { threads: [], total: 0, page, perPage, hasMore: false };
      }

      const limitValue = perPageInput === false ? total : perPageNormalized;
      const rows = await this.operations.loadMany<ThreadRow>({
        tableName: TABLE_THREADS,
        whereClause,
        orderBy: `${quoteIdentifier(field, 'column name')} ${direction}, ${quoteIdentifier('id', 'column name')} ${direction}`,
        offset,
        limit: limitValue,
      });
      const threads = rows.map(row => this.mapThread(row));

      return {
        threads,
        total,
        page,
        perPage,
        hasMore: perPageInput === false ? false : offset + perPageNormalized < total,
      };
    } catch (error) {
      // Re-throw USER errors (validation errors) directly so callers get proper 400 responses
      if (error instanceof MastraError && error.category === ErrorCategory.USER) {
        throw error;
      }
      const mastraError = new MastraError(
        {
          id: createStorageErrorId('MYSQL', 'LIST_THREADS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { filter: JSON.stringify(filter ?? {}) },
        },
        error,
      );
      this.logger?.error?.(mastraError.toString());
      this.logger?.trackException?.(mastraError);
      throw mastraError;
    }
  }

  public async getThreadsByResourceId(args: { resourceId: string } & ThreadSortOptions): Promise<StorageThreadType[]> {
    const { threads } = await this.listThreads({
      filter: { resourceId: args.resourceId },
      orderBy: args.orderBy || args.sortDirection ? { field: args.orderBy, direction: args.sortDirection } : undefined,
      page: 0,
      perPage: false,
    });

    return threads;
  }

  public async getThreadsByResourceIdPaginated(
    args: {
      resourceId: string;
    } & PaginationArgs &
      ThreadSortOptions,
  ): Promise<PaginationInfo & { threads: StorageThreadType[] }> {
    return this.listThreads({
      filter: { resourceId: args.resourceId },
      page: args.page as number | undefined,
      perPage: args.perPage as number | false | undefined,
      orderBy: args.orderBy || args.sortDirection ? { field: args.orderBy, direction: args.sortDirection } : undefined,
    });
  }

  async saveThread({ thread, fence }: { thread: StorageThreadType; fence?: RunFence }): Promise<StorageThreadType> {
    assertNotQueueThreadId(thread.id, 'saveThread');
    try {
      return await inTransaction(this.pool, async q => {
        await this.#assertFence(q, fence, 'saveThread');
        // A re-save keeps the stored owner and createdAt. When the id belongs to another resource, refuse
        // the save instead of splitting ownership between the thread and its messages.
        await this.upsertThread(q, thread);
        const saved = await this.#readThread(q, thread.id);
        if (saved?.resourceId !== thread.resourceId) {
          throw new MastraError({
            id: createStorageErrorId('MYSQL', 'SAVE_THREAD', 'RESOURCE_ID_MISMATCH'),
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.USER,
            text: `Thread ${thread.id} already exists and belongs to a different resource. Use updateThreadResourceId to move a thread and its messages to another resource.`,
            details: { threadId: thread.id, resourceId: thread.resourceId },
          });
        }
        return saved;
      });
    } catch (error) {
      if (error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: 'MYSQL_MEMORY_SAVE_THREAD_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: thread.id },
        },
        error,
      );
    }
  }

  async updateThread({
    id,
    title,
    metadata,
    fence,
  }: {
    id: string;
    title?: string;
    metadata?: Record<string, unknown>;
    fence?: RunFence;
  }): Promise<StorageThreadType> {
    try {
      const notFound = () =>
        new MastraError({
          id: createStorageErrorId('MYSQL', 'UPDATE_THREAD', 'NOT_FOUND'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          text: `Thread ${id} not found`,
          details: { threadId: id },
        });

      if (metadata === undefined) {
        return await this.#fenced(fence, 'updateThread', async q => {
          // Leave metadata alone: rewriting it from an earlier read would drop a
          // metadata write that landed in between.
          const statement = prepareUpdateStatement({
            tableName: TABLE_THREADS,
            keys: { id },
            updates: { ...(title != null ? { title } : {}), updatedAt: new Date() },
          });
          await q.execute(statement.sql, statement.args);
          const thread = await this.#readThread(q, id);
          if (!thread) throw notFound();
          return thread;
        });
      }

      // Merge under a row lock in one transaction, so concurrent metadata merges
      // from other processes serialize instead of overwriting each other.
      return await inTransaction(this.pool, async q => {
        await this.#assertFence(q, fence, 'updateThread');
        const existing = await this.#readThread(q, id, undefined, true);
        if (!existing) throw notFound();

        const mergedMetadata = {
          ...(existing.metadata ?? {}),
          ...(metadata ?? {}),
        } as Record<string, unknown>;

        const updatedAt = new Date();
        const statement = prepareUpdateStatement({
          tableName: TABLE_THREADS,
          keys: { id },
          updates: {
            title: title ?? existing.title,
            metadata: JSON.stringify(mergedMetadata),
            updatedAt,
          },
        });
        await q.execute(statement.sql, statement.args);

        return {
          ...existing,
          title: title ?? existing.title,
          metadata: mergedMetadata,
          updatedAt,
        } satisfies StorageThreadType;
      });
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: 'MYSQL_MEMORY_UPDATE_THREAD_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: id },
        },
        error,
      );
    }
  }

  /**
   * Cross-process atomic metadata read-modify-write: the thread row stays locked from the
   * read through the write, so writers from any process serialize.
   */
  override async updateThreadMetadata({
    id,
    resourceId,
    update,
    fence,
  }: {
    id: string;
    resourceId?: string;
    update: (thread: StorageThreadType) => Record<string, unknown> | undefined;
    fence?: RunFence;
  }): Promise<StorageThreadType | null> {
    const callbackError: { error?: unknown } = {};
    try {
      return await inTransaction(this.pool, async q => {
        await this.#assertFence(q, fence, 'updateThreadMetadata');
        const thread = await this.#readThread(q, id, resourceId, true);
        if (!thread) return null;
        let metadata: Record<string, unknown> | undefined;
        try {
          metadata = update(thread);
        } catch (error) {
          callbackError.error = error;
          throw error;
        }
        if (!metadata) return thread;

        const merged = { ...(thread.metadata ?? {}), ...metadata };
        const updatedAt = new Date();
        const statement = prepareUpdateStatement({
          tableName: TABLE_THREADS,
          keys: { id },
          updates: { metadata: JSON.stringify(merged), updatedAt },
        });
        await q.execute(statement.sql, statement.args);
        return { ...thread, metadata: merged, updatedAt };
      });
    } catch (error) {
      if (error === callbackError.error || error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MYSQL', 'UPDATE_THREAD_METADATA', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: id },
        },
        error,
      );
    }
  }

  /**
   * Locks thread rows, in one order, before any of their message rows, as every writer of a
   * thread's messages does, so two writers of one thread run one after the other instead of waiting
   * on each other's message rows. Returns the given ids whose thread exists and is now locked.
   */
  async #lockThreads(q: Queryable, threadIds: Iterable<string>): Promise<Set<string>> {
    const locked = new Set<string>();
    for (const threadId of [...new Set(threadIds)].sort(byId)) {
      const [rows] = await q.execute<RowDataPacket[]>(`SELECT id FROM ${THREADS} WHERE id = ? FOR UPDATE`, [threadId]);
      if (rows[0]) locked.add(threadId);
    }
    return locked;
  }

  async deleteThread({ threadId }: { threadId: string }): Promise<void> {
    // No thread has a reserved id; deleting by it would remove another thread's queued signals.
    if (isQueueThreadId(threadId)) return;
    try {
      await inTransaction(this.pool, async q => {
        await this.#lockThreads(q, [threadId]);
        await q.execute(`DELETE FROM ${MESSAGES} WHERE thread_id = ? AND ${NOT_QUEUED}`, [threadId]);
        await q.execute(`DELETE FROM ${MESSAGES} WHERE thread_id IN (?, ?, ?) AND ${QUEUED}`, [
          pendingQueueThreadId(threadId),
          takenQueueThreadId(threadId),
          queuedQueueThreadId(threadId),
        ]);
        await q.execute(`DELETE FROM ${THREADS} WHERE id = ?`, [threadId]);
      });
    } catch (error) {
      throw new MastraError(
        {
          id: 'MYSQL_MEMORY_DELETE_THREAD_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId },
        },
        error,
      );
    }
  }

  async listMessagesById({ messageIds }: { messageIds: string[] }): Promise<{ messages: MastraDBMessage[] }> {
    if (messageIds.length === 0) return { messages: [] };

    const placeholders = messageIds.map(() => '?').join(', ');
    const sql = `SELECT id, thread_id, content, role, type, createdAt, resourceId FROM ${formatTableName(TABLE_MESSAGES)} WHERE id IN (${placeholders}) ORDER BY ${quoteIdentifier('createdAt', 'column name')} ASC`;

    try {
      const [rows] = await this.pool.execute<RowDataPacket[]>(sql, messageIds);
      const messages = (rows as unknown as MessageRow[]).map(row => this.mapMessage(row));
      return { messages };
    } catch (error) {
      throw new MastraError(
        {
          id: 'MYSQL_MEMORY_LIST_MESSAGES_BY_ID_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  async saveMessages(args: {
    messages: MastraDBMessage[];
    fence?: RunFence;
  }): Promise<{ messages: MastraDBMessage[] }> {
    const messages = args.messages;
    if (messages.length === 0) {
      return { messages: [] };
    }
    for (const message of messages) assertNotQueueThreadId(message.threadId, 'saveMessages');

    const threadIds = new Set<string>();
    for (const message of messages) {
      if (!message.threadId || !message.threadId.trim()) {
        throw new MastraError({
          id: createStorageErrorId('MYSQL', 'SAVE_MESSAGES', 'INVALID_INPUT'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          text: 'Thread ID is required',
          details: { messageId: message.id ?? null },
        });
      }
      threadIds.add(message.threadId);
      if (!message.resourceId) {
        throw new MastraError({
          id: createStorageErrorId('MYSQL', 'SAVE_MESSAGES', 'INVALID_INPUT'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          text: `Expected to find a resourceId for message, but couldn't find one. An unexpected error has occurred.`,
          details: { messageId: message.id ?? null, threadId: message.threadId },
        });
      }
    }

    const records = messages.map(message => ({
      id: message.id ?? globalThis.crypto.randomUUID(),
      thread_id: message.threadId!,
      content: JSON.stringify(message.content ?? message),
      role: message.role,
      type: message.type ?? 'v2',
      createdAt: transformToSqlValue(message.createdAt ? new Date(message.createdAt) : new Date()),
      resourceId: message.resourceId ?? null,
    }));
    const insertedIds = records.map(record => record.id);

    try {
      await inTransaction(this.pool, async q => {
        await this.#assertFence(q, args.fence, 'saveMessages');
        const locked = await this.#lockThreads(q, threadIds);
        for (const threadId of threadIds) {
          if (locked.has(threadId)) continue;
          throw new MastraError({
            id: createStorageErrorId('MYSQL', 'SAVE_MESSAGES', 'NOT_FOUND'),
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.USER,
            text: `Thread ${threadId} not found`,
            details: { threadId },
          });
        }

        // Sorted because a save can move rows out of a thread it does not lock.
        for (const record of [...records].sort((a, b) => byId(a.id, b.id))) {
          // A queued signal saved under its own thread becomes a message that takes the saved createdAt; any
          // other stored row keeps its own. MySQL assigns in order, so createdAt is set before thread_id.
          await q.execute(
            `INSERT INTO ${MESSAGES} (id, thread_id, content, role, type, createdAt, resourceId)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               createdAt = IF(${QUEUED} AND thread_id IN (
                 CONCAT('${pendingQueueThreadId('')}', VALUES(thread_id)),
                 CONCAT('${takenQueueThreadId('')}', VALUES(thread_id)),
                 CONCAT('${queuedQueueThreadId('')}', VALUES(thread_id))
               ), VALUES(createdAt), createdAt),
               thread_id = VALUES(thread_id), content = VALUES(content), role = VALUES(role), type = VALUES(type), resourceId = VALUES(resourceId)`,
            [
              record.id,
              record.thread_id,
              record.content,
              record.role,
              record.type,
              record.createdAt,
              record.resourceId,
            ],
          );
        }

        const updatedAt = transformToSqlValue(new Date());
        for (const threadId of threadIds) {
          await q.execute(`UPDATE ${THREADS} SET updatedAt = ? WHERE id = ?`, [updatedAt, threadId]);
        }
      });
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: 'MYSQL_MEMORY_SAVE_MESSAGES_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }

    const { messages: persisted } = await this.listMessagesById({ messageIds: insertedIds });
    const ordered = insertedIds.map(id => persisted.find(msg => msg.id === id)).filter(Boolean) as MastraDBMessage[];
    return { messages: ordered };
  }

  async updateMessages(args: {
    messages: (Partial<Omit<MastraDBMessage, 'createdAt'>> & {
      id: string;
      content?: Partial<MastraMessageContentV2>;
    })[];
    fence?: RunFence;
  }): Promise<MastraDBMessage[]> {
    const { messages } = args;
    if (!messages.length) return [];
    for (const message of messages) assertNotQueueThreadId(message.threadId, 'updateMessages');

    try {
      const messageIds = messages.map(m => m.id);
      const placeholders = messageIds.map(() => '?').join(', ');
      return await inTransaction(this.pool, async q => {
        await this.#assertFence(q, args.fence, 'updateMessages');
        // Without locks: it only finds the threads to lock before the message rows.
        const [stored] = await q.execute<RowDataPacket[]>(
          `SELECT DISTINCT thread_id FROM ${MESSAGES} WHERE id IN (${placeholders})`,
          messageIds,
        );
        await this.#lockThreads(q, [
          ...stored.flatMap(row => (row.thread_id ? [String(row.thread_id)] : [])),
          ...messages.flatMap(message => (message.threadId ? [message.threadId] : [])),
        ]);
        return this.#updateLockedMessages(q, messages);
      });
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: 'MYSQL_MEMORY_UPDATE_MESSAGES_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  /** The writes of {@link updateMessages} once the messages' threads are locked. */
  async #updateLockedMessages(
    q: Queryable,
    messages: Parameters<MemoryMySQL['updateMessages']>[0]['messages'],
  ): Promise<MastraDBMessage[]> {
    const read = async (lock = '') => {
      const [rows] = await q.execute<RowDataPacket[]>(
        `SELECT id, thread_id, content, role, type, createdAt, resourceId FROM ${MESSAGES}
         WHERE id IN (${messages.map(() => '?').join(', ')}) ORDER BY createdAt ASC${lock}`,
        messages.map(m => m.id),
      );
      // A queued signal is not a message yet, so it counts as missing.
      return (rows as unknown as MessageRow[])
        .filter(row => !isQueueThreadId(row.thread_id))
        .map(row => this.mapMessage(row));
    };
    const existing = await read(' FOR UPDATE');
    const existingMap = new Map(existing.map(msg => [msg.id, msg]));

    const updates: { keys: Record<string, any>; data: Record<string, any> }[] = [];
    const affectedThreads = new Map<string, Date>();

    for (const update of messages) {
      const current = existingMap.get(update.id);
      if (!current) continue;

      const targetThreadId = update.threadId ?? current.threadId;
      if (!targetThreadId) {
        // If threadId is somehow missing, skip this update safely
        continue;
      }
      const data: Record<string, any> = {};

      if (update.threadId && update.threadId !== current.threadId) {
        data.thread_id = update.threadId;
      }
      if (update.role) {
        data.role = update.role;
      }
      if (update.type) {
        data.type = update.type;
      }
      if (update.resourceId !== undefined) {
        data.resourceId = update.resourceId;
      }

      if (update.content) {
        const existingContent = (current.content ?? {}) as Record<string, any>;
        const mergedContent: Record<string, any> = { ...existingContent, ...update.content };
        if (
          existingContent.metadata &&
          typeof existingContent.metadata === 'object' &&
          update.content.metadata &&
          typeof update.content.metadata === 'object'
        ) {
          mergedContent.metadata = {
            ...(existingContent.metadata as Record<string, any>),
            ...(update.content.metadata as Record<string, any>),
          };
        }
        data.content = JSON.stringify(mergedContent);
      }

      if (Object.keys(data).length === 0) {
        continue;
      }

      updates.push({ keys: { id: update.id }, data });

      const now = new Date();
      affectedThreads.set(targetThreadId, now);
      if (update.threadId && update.threadId !== current.threadId && current.threadId) {
        affectedThreads.set(current.threadId, now);
      }
    }

    if (!updates.length) return existing;

    for (const { keys, data } of updates) {
      const statement = prepareUpdateStatement({ tableName: TABLE_MESSAGES, updates: data, keys });
      await q.execute(statement.sql, statement.args);
    }
    for (const [threadId, timestamp] of affectedThreads.entries()) {
      const statement = prepareUpdateStatement({
        tableName: TABLE_THREADS,
        updates: { updatedAt: timestamp },
        keys: { id: threadId },
      });
      await q.execute(statement.sql, statement.args);
    }
    return read();
  }

  async deleteMessages(messageIds: string[], options?: { fence?: RunFence }): Promise<void> {
    if (!messageIds.length) return;
    try {
      await inTransaction(this.pool, async q => {
        await this.#assertFence(q, options?.fence, 'deleteMessages');
        const placeholders = messageIds.map(() => '?').join(', ');
        const [rows] = await q.execute<RowDataPacket[]>(
          `SELECT id, thread_id FROM ${MESSAGES} WHERE id IN (${placeholders})`,
          messageIds,
        );
        // A queued signal is not a message; `cancelPendingSignals` removes a pending one.
        const kept = (rows as { id: string; thread_id: string | null }[]).filter(
          row => !isQueueThreadId(row.thread_id),
        );
        if (!kept.length) return;
        const threadIds = [...new Set(kept.flatMap(row => (row.thread_id ? [row.thread_id] : [])))];

        await this.#lockThreads(q, threadIds);
        await q.execute(
          `DELETE FROM ${MESSAGES} WHERE id IN (${kept.map(() => '?').join(', ')})`,
          kept.map(row => row.id),
        );

        if (threadIds.length) {
          const threadPlaceholders = threadIds.map(() => '?').join(', ');
          const timestamp = transformToSqlValue(new Date());
          await q.execute(
            `UPDATE ${formatTableName(TABLE_THREADS)} SET ${quoteIdentifier('updatedAt', 'column name')} = ? WHERE id IN (${threadPlaceholders})`,
            [timestamp, ...threadIds],
          );
        }
      });
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: 'MYSQL_MEMORY_DELETE_MESSAGES_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  async cloneThread(args: StorageCloneThreadInput): Promise<StorageCloneThreadOutput> {
    const { sourceThreadId, newThreadId: providedThreadId, resourceId, title, metadata, options } = args;

    // Get the source thread
    const sourceThread = await this.getThreadById({ threadId: sourceThreadId });
    if (!sourceThread) {
      throw new MastraError({
        id: createStorageErrorId('MYSQL', 'CLONE_THREAD', 'SOURCE_NOT_FOUND'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: `Source thread with id ${sourceThreadId} not found`,
        details: { sourceThreadId },
      });
    }

    // Use provided ID or generate a new one
    const newThreadId = providedThreadId || globalThis.crypto.randomUUID();
    assertNotQueueThreadId(newThreadId, 'cloneThread');

    // Check if the new thread ID already exists
    const existingThread = await this.getThreadById({ threadId: newThreadId });
    if (existingThread) {
      throw new MastraError({
        id: createStorageErrorId('MYSQL', 'CLONE_THREAD', 'THREAD_EXISTS'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: `Thread with id ${newThreadId} already exists`,
        details: { newThreadId },
      });
    }

    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();

      // Build message query with filters
      let messageQuery = `SELECT id, thread_id, content, role, type, createdAt, resourceId
                          FROM ${MESSAGES} WHERE thread_id = ? AND ${NOT_QUEUED}`;
      const messageParams: any[] = [sourceThreadId];

      // Apply date filters
      if (options?.messageFilter?.startDate) {
        messageQuery += ` AND createdAt >= ?`;
        messageParams.push(transformToSqlValue(options.messageFilter.startDate));
      }
      if (options?.messageFilter?.endDate) {
        messageQuery += ` AND createdAt <= ?`;
        messageParams.push(transformToSqlValue(options.messageFilter.endDate));
      }

      // Apply message ID filter
      if (options?.messageFilter?.messageIds && options.messageFilter.messageIds.length > 0) {
        const placeholders = options.messageFilter.messageIds.map(() => '?').join(', ');
        messageQuery += ` AND id IN (${placeholders})`;
        messageParams.push(...options.messageFilter.messageIds);
      }

      messageQuery += ` ORDER BY createdAt ASC`;

      // Apply message limit (from most recent, so we need to reverse order for limit then sort back)
      if (options?.messageLimit && options.messageLimit > 0) {
        const limitQuery = `SELECT * FROM (${messageQuery.replace('ORDER BY createdAt ASC', 'ORDER BY createdAt DESC')} LIMIT ?) AS limited ORDER BY createdAt ASC`;
        messageParams.push(options.messageLimit);
        messageQuery = limitQuery;
      }

      const [sourceMessageRows] = await connection.execute<RowDataPacket[]>(messageQuery, messageParams);

      const now = new Date();

      // Determine the last message ID for clone metadata
      const lastMessageId =
        sourceMessageRows.length > 0 ? (sourceMessageRows[sourceMessageRows.length - 1] as any).id : undefined;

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
      await connection.execute(
        `INSERT INTO ${formatTableName(TABLE_THREADS)} (id, resourceId, title, metadata, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          newThread.id,
          newThread.resourceId,
          newThread.title,
          newThread.metadata ? JSON.stringify(newThread.metadata) : null,
          transformToSqlValue(now),
          transformToSqlValue(now),
        ],
      );

      // Clone messages with new IDs
      const clonedMessages: MastraDBMessage[] = [];
      const messageIdMap: Record<string, string> = {};
      const targetResourceId = resourceId || sourceThread.resourceId;

      for (const sourceRow of sourceMessageRows) {
        const row = sourceRow as MessageRow;
        const newMessageId = globalThis.crypto.randomUUID();
        messageIdMap[row.id] = newMessageId;

        let content = row.content;
        try {
          content = typeof content === 'string' ? JSON.parse(content) : content;
        } catch {
          // use content as-is
        }

        const msgCreatedAt = parseDateTime(row.createdAt) ?? now;

        await connection.execute(
          `INSERT INTO ${formatTableName(TABLE_MESSAGES)} (id, thread_id, content, createdAt, role, type, resourceId)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            newMessageId,
            newThreadId,
            typeof row.content === 'string' ? row.content : JSON.stringify(row.content),
            transformToSqlValue(msgCreatedAt),
            row.role,
            row.type || 'v2',
            targetResourceId,
          ],
        );

        clonedMessages.push({
          id: newMessageId,
          threadId: newThreadId,
          content: content as MastraMessageContentV2,
          role: row.role as MastraDBMessage['role'],
          type: row.type ?? undefined,
          createdAt: msgCreatedAt,
          resourceId: targetResourceId,
        });
      }

      await connection.commit();

      return {
        thread: newThread,
        clonedMessages,
        messageIdMap,
      };
    } catch (error) {
      await connection.rollback();
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('MYSQL', 'CLONE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { sourceThreadId, newThreadId },
        },
        error,
      );
    } finally {
      connection.release();
    }
  }

  async listMessages(args: StorageListMessagesInput): Promise<StorageListMessagesOutput> {
    const { threadId, resourceId, filter, orderBy, page = 0, perPage: perPageInput } = args;
    const selectBy = (
      args as StorageListMessagesInput & {
        selectBy?: { include?: StorageListMessagesInput['include']; last?: number; vectorSearchString?: string };
      }
    ).selectBy;
    const include = args.include ?? selectBy?.include;
    const metadataFilter = validateStorageMetadataFilter(filter?.metadata);

    // Normalize threadId to array
    const threadIds = Array.isArray(threadId) ? threadId : [threadId];

    if (threadIds.length === 0 || threadIds.some(id => !id.trim())) {
      throw emitValidationError('threadId must be a non-empty string or array of non-empty strings');
    }
    for (const id of threadIds) assertNotQueueThreadId(id, 'listMessages');

    const primaryThreadId = threadIds[0]!;

    const normalizedPerPage = normalizePerPage(perPageInput, 40);
    const { offset, perPage } = calculatePagination(page, perPageInput, normalizedPerPage);

    const field = orderBy?.field ?? 'createdAt';
    const direction = (orderBy?.direction ?? 'ASC').toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
    const comparator = (a: MastraDBMessage, b: MastraDBMessage) => {
      const aValue = field === 'createdAt' ? new Date(a.createdAt).getTime() : (a as any)[field];
      const bValue = field === 'createdAt' ? new Date(b.createdAt).getTime() : (b as any)[field];

      if (aValue == null && bValue == null) return a.id.localeCompare(b.id);
      if (aValue == null) return 1;
      if (bValue == null) return -1;
      if (aValue === bValue) return a.id.localeCompare(b.id);

      if (typeof aValue === 'number' && typeof bValue === 'number') {
        return direction === 'ASC' ? aValue - bValue : bValue - aValue;
      }
      return direction === 'ASC'
        ? String(aValue).localeCompare(String(bValue))
        : String(bValue).localeCompare(String(aValue));
    };

    try {
      const conditions: string[] = [];
      const params: any[] = [];

      if (threadIds.length === 1) {
        conditions.push(`${quoteIdentifier('thread_id', 'column name')} = ?`);
        params.push(threadIds[0]!);
      } else {
        const placeholders = threadIds.map(() => '?').join(', ');
        conditions.push(`${quoteIdentifier('thread_id', 'column name')} IN (${placeholders})`);
        params.push(...threadIds);
      }
      conditions.push(NOT_QUEUED);

      if (resourceId) {
        conditions.push(`${quoteIdentifier('resourceId', 'column name')} = ?`);
        params.push(resourceId);
      }

      if (filter?.dateRange?.start) {
        const startOp = filter.dateRange.startExclusive ? '>' : '>=';
        conditions.push(`${quoteIdentifier('createdAt', 'column name')} ${startOp} ?`);
        params.push(transformToSqlValue(filter.dateRange.start));
      }
      if (filter?.dateRange?.end) {
        const endOp = filter.dateRange.endExclusive ? '<' : '<=';
        conditions.push(`${quoteIdentifier('createdAt', 'column name')} ${endOp} ?`);
        params.push(transformToSqlValue(filter.dateRange.end));
      }

      addMySQLMessageMetadataFilter(conditions, params, metadataFilter);

      if (selectBy?.vectorSearchString) {
        conditions.push(`${quoteIdentifier('content', 'column name')} LIKE ?`);
        params.push(`%${selectBy.vectorSearchString}%`);
      }

      const whereSql = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
      const tableName = formatTableName(TABLE_MESSAGES);

      // Fast path: perPage=0 with no includes returns empty immediately
      if (perPage === 0 && (!include || include.length === 0)) {
        return {
          messages: [],
          total: 0,
          page,
          perPage,
          hasMore: false,
        };
      }

      // Fast path: perPage=0 with includes skips COUNT and main query
      if (perPage === 0 && include && include.length > 0) {
        const includeRows = await this._getIncludedMessages({ include, resourceId });
        if (!includeRows || includeRows.length === 0) {
          return {
            messages: [],
            total: 0,
            page,
            perPage,
            hasMore: false,
          };
        }

        const includeMessages = includeRows.map(row => this.mapMessage(row));
        const list = new MessageList();
        list.add(includeMessages, 'memory');
        const messages = list.get.all.db().sort(comparator);

        return {
          messages,
          total: 0,
          page,
          perPage,
          hasMore: false,
        };
      }

      const [countRows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT COUNT(*) as count FROM ${tableName}${whereSql}`,
        params,
      );
      const total = Number(countRows[0]?.count ?? 0);

      // If nothing to return and no include, short circuit
      if (total === 0 && (!include || include.length === 0)) {
        return {
          messages: [],
          total: 0,
          page,
          perPage,
          hasMore: false,
        };
      }

      // last takes precedence over perPage
      const lastLimit =
        selectBy?.last !== undefined
          ? typeof selectBy.last === 'number' && selectBy.last > 0
            ? selectBy.last
            : Number.MAX_SAFE_INTEGER
          : undefined;

      const limitValue = lastLimit !== undefined ? lastLimit : perPageInput === false ? total : normalizedPerPage;
      const safeLimit = Math.max(0, Number(limitValue));
      const safeOffset = lastLimit !== undefined ? Math.max(0, total - safeLimit) : Math.max(0, Number(offset));

      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT id, thread_id, content, role, type, createdAt, resourceId FROM ${tableName}${whereSql} ORDER BY ${quoteIdentifier(field, 'column name')} ${direction} LIMIT ${safeLimit} OFFSET ${safeOffset}`,
        params,
      );

      const messagesByThread = new Map<string, MastraDBMessage[]>();
      const paginatedMain = (rows as unknown as MessageRow[]).map(row => this.mapMessage(row));
      messagesByThread.set(primaryThreadId, paginatedMain);

      const includeMessages = await this.collectIncludeMessages({
        threadId: primaryThreadId,
        include,
        messagesByThread,
        resourceId,
      });

      const combinedMap = new Map<string, MastraDBMessage>();
      for (const msg of paginatedMain) combinedMap.set(msg.id, msg);
      for (const msg of includeMessages) combinedMap.set(msg.id, msg);

      const combinedMessages = Array.from(combinedMap.values()).sort(comparator);

      const list = new MessageList();
      list.add(combinedMessages, 'memory');
      const normalizedMessages = list.get.all.db();
      const messages = [...normalizedMessages].sort(comparator);

      const baseHasMore = perPageInput === false ? false : safeOffset + safeLimit < total;

      const threadIdSet = new Set(threadIds);
      const mainThreadMessageCount = messages.filter(
        msg => msg.threadId !== undefined && threadIdSet.has(msg.threadId),
      ).length;
      const hasMore = metadataFilter || !include?.length || mainThreadMessageCount < total ? baseHasMore : false;

      return {
        messages,
        total,
        page,
        perPage,
        hasMore,
      };
    } catch (error) {
      // Re-throw USER errors (validation errors) directly so callers get proper 400 responses
      if (error instanceof MastraError && error.category === ErrorCategory.USER) {
        throw error;
      }
      const mastraError = new MastraError(
        {
          id: createStorageErrorId('MYSQL', 'LIST_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            threadId: Array.isArray(threadId) ? threadId.join(',') : threadId,
            resourceId: resourceId ?? '',
            page,
          },
        },
        error,
      );
      this.logger?.error?.(mastraError.toString());
      this.logger?.trackException?.(mastraError);
      throw mastraError;
    }
  }

  public async listMessagesByResourceId(
    args: StorageListMessagesByResourceIdInput,
  ): Promise<StorageListMessagesOutput> {
    const { resourceId, include, filter, perPage: perPageInput, page = 0, orderBy } = args;
    const metadataFilter = validateStorageMetadataFilter(filter?.metadata);

    if (!resourceId || typeof resourceId !== 'string' || resourceId.trim().length === 0) {
      throw new MastraError(
        {
          id: createStorageErrorId('MYSQL', 'LIST_MESSAGES', 'INVALID_QUERY'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { resourceId: resourceId ?? '' },
        },
        new Error('resourceId is required'),
      );
    }

    if (page < 0) {
      throw new MastraError(
        {
          id: createStorageErrorId('MYSQL', 'LIST_MESSAGES', 'INVALID_PAGE'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { page },
        },
        new Error('page must be >= 0'),
      );
    }

    const perPage = normalizePerPage(perPageInput, 40);
    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);

    try {
      const { field, direction } = this.parseOrderBy(orderBy, 'ASC');

      const conditions: string[] = [];
      const params: any[] = [];

      conditions.push(`${quoteIdentifier('resourceId', 'column name')} = ?`);
      params.push(resourceId);

      if (filter?.dateRange?.start) {
        const startOp = filter.dateRange.startExclusive ? '>' : '>=';
        conditions.push(`${quoteIdentifier('createdAt', 'column name')} ${startOp} ?`);
        params.push(transformToSqlValue(filter.dateRange.start));
      }

      if (filter?.dateRange?.end) {
        const endOp = filter.dateRange.endExclusive ? '<' : '<=';
        conditions.push(`${quoteIdentifier('createdAt', 'column name')} ${endOp} ?`);
        params.push(transformToSqlValue(filter.dateRange.end));
      }

      addMySQLMessageMetadataFilter(conditions, params, metadataFilter);

      const whereSql = `WHERE ${conditions.join(' AND ')}`;
      const tableName = formatTableName(TABLE_MESSAGES);

      const [countRows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT COUNT(*) as count FROM ${tableName} ${whereSql}`,
        params,
      );
      const total = Number(countRows[0]?.count ?? 0);

      if (total === 0 && (!include || include.length === 0)) {
        return {
          messages: [],
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      const limitValue = perPageInput === false ? total : perPage;

      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT id, thread_id, content, role, type, createdAt, resourceId FROM ${tableName} ${whereSql} ORDER BY ${quoteIdentifier(field, 'column name')} ${direction} LIMIT ${Number(limitValue)} OFFSET ${Number(offset)}`,
        params,
      );
      const messages: MastraDBMessage[] = (rows as unknown as MessageRow[]).map(row => this.mapMessage(row));

      const messageIds = new Set(messages.map(m => m.id));
      if (include && include.length > 0) {
        // For listMessagesByResourceId, resolve threadId for include items that don't have one
        const resolvedInclude = await Promise.all(
          include.map(async inc => {
            if (inc.threadId) return inc;
            // Look up the message's thread_id
            const [msgRows] = await this.pool.execute<RowDataPacket[]>(
              `SELECT thread_id FROM ${tableName} WHERE id = ? AND ${quoteIdentifier('resourceId', 'column name')} = ? LIMIT 1`,
              [inc.id, resourceId],
            );
            const threadId = msgRows?.[0]?.thread_id as string | undefined;
            return threadId ? { ...inc, threadId } : inc;
          }),
        );
        const validInclude = resolvedInclude.filter(inc => inc.threadId);
        if (validInclude.length > 0) {
          const messagesByThread = new Map<string, MastraDBMessage[]>();
          const includeMessages = await this.collectIncludeMessages({
            threadId: validInclude[0]!.threadId!,
            include: validInclude,
            messagesByThread,
            resourceId,
          });
          for (const includeMsg of includeMessages) {
            if (!messageIds.has(includeMsg.id)) {
              messages.push(includeMsg);
              messageIds.add(includeMsg.id);
            }
          }
        }
      }

      const list = new MessageList().add(messages, 'memory');
      let finalMessages = list.get.all.db();

      finalMessages = finalMessages.sort((a, b) => {
        const isDateField = field === 'createdAt' || field === 'updatedAt';
        const aValue = isDateField ? new Date((a as any)[field]).getTime() : (a as any)[field];
        const bValue = isDateField ? new Date((b as any)[field]).getTime() : (b as any)[field];

        if (typeof aValue === 'number' && typeof bValue === 'number') {
          return direction === 'ASC' ? aValue - bValue : bValue - aValue;
        }
        return direction === 'ASC'
          ? String(aValue).localeCompare(String(bValue))
          : String(bValue).localeCompare(String(aValue));
      });

      const hasMore = perPageInput !== false && offset + perPage < total;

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
          id: createStorageErrorId('MYSQL', 'LIST_MESSAGES_BY_RESOURCE_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { resourceId },
        },
        error,
      );
      this.logger?.error?.(mastraError.toString());
      this.logger?.trackException?.(mastraError);
      throw mastraError;
    }
  }

  // ============================================
  // Pending Agent Signals
  //
  // Lock order: a transaction locks the thread row before any message row. A send for a run holds a
  // shared lock on it, so sends do not wait for each other; every other write holds it exclusively.
  // Each transaction is READ COMMITTED (`inTransaction`), so a statement after a lock wait sees what
  // committed during the wait, and an empty queue takes no gap lock that would block other sends.
  // ============================================

  #signalError(operation: string, error: unknown, details: Record<string, string>): MastraError {
    return new MastraError(
      {
        id: createStorageErrorId('MYSQL', operation, 'FAILED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details,
      },
      error,
    );
  }

  async #lockSignalThread(
    q: Queryable,
    threadId: string,
    mode: 'SHARE' | 'UPDATE' = 'UPDATE',
  ): Promise<{ resourceId: string; signalRunId: string | null } | undefined> {
    const [rows] = await q.execute<RowDataPacket[]>(
      `SELECT resourceId, signalRunId FROM ${THREADS} WHERE id = ? FOR ${mode}`,
      [threadId],
    );
    return rows[0] as { resourceId: string; signalRunId: string | null } | undefined;
  }

  /** Moves every row under one of a thread's queue ids to another. The caller holds the thread exclusively. */
  async #moveSignals(q: Queryable, from: string, to: string): Promise<void> {
    await q.execute(`UPDATE ${MESSAGES} SET thread_id = ? WHERE thread_id = ? AND ${QUEUED}`, [to, from]);
  }

  /** The given ids that name a pending or queued row of the thread. The caller holds the thread exclusively. */
  async #waitingSignalIds(q: Queryable, threadId: string, ids: string[]): Promise<Set<string>> {
    const [rows] = await q.execute<RowDataPacket[]>(
      `SELECT id FROM ${MESSAGES} WHERE thread_id IN (?, ?) AND ${QUEUED} FOR UPDATE`,
      [pendingQueueThreadId(threadId), queuedQueueThreadId(threadId)],
    );
    const waiting = new Set(rows.map(row => String(row.id)));
    return new Set(ids.filter(id => waiting.has(id)));
  }

  /**
   * Signal rows as messages of `threadId` carrying `resourceId`, the thread's current one, ordered
   * by createdAt, then id in code unit order.
   */
  #toSignalMessages(threadId: string, resourceId: string | null | undefined, rows: RowDataPacket[]): MastraDBMessage[] {
    return rows
      .map(row => {
        const { resourceId: _stored, ...message } = this.mapMessage(row as MessageRow);
        return { ...message, threadId, ...(resourceId && { resourceId }) } as MastraDBMessage;
      })
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || byId(a.id, b.id));
  }

  override async setSignalRun({ threadId, runId }: { threadId: string; runId: string }): Promise<void> {
    assertNotQueueThreadId(threadId, 'setSignalRun');
    try {
      await inTransaction(this.pool, async q => {
        const thread = await this.#lockSignalThread(q, threadId);
        if (!thread || thread.signalRunId === runId) return;
        // The run the queued rows waited for is gone.
        await this.#moveSignals(q, queuedQueueThreadId(threadId), pendingQueueThreadId(threadId));
        await q.execute(`UPDATE ${THREADS} SET signalRunId = ? WHERE id = ?`, [runId, threadId]);
      });
    } catch (error) {
      throw this.#signalError('SET_SIGNAL_RUN', error, { threadId, runId });
    }
  }

  override async tryAdmitSignalRun(args: TryAdmitSignalRunArgs): Promise<TryAdmitSignalRunResult> {
    const { threadId, fence, predecessor } = args;
    assertNotQueueThreadId(threadId, 'tryAdmitSignalRun');

    if (predecessor?.fence.runId === fence.runId) {
      throw new MastraError({
        id: createStorageErrorId('MYSQL', 'TRY_ADMIT_SIGNAL_RUN', 'INVALID_PREDECESSOR'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: 'A run cannot be its own predecessor',
        details: { threadId, runId: fence.runId },
      });
    }

    try {
      // Raising the predecessor's fence can lose its first insert to another raise.
      return await inTransaction(this.pool, q => this.#admitSignalRun(q, args), { retryDuplicate: true });
    } catch (error) {
      if (error instanceof SignalRunAdmissionRollback) return error.answer;
      if (error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw this.#signalError('TRY_ADMIT_SIGNAL_RUN', error, { threadId, runId: fence.runId });
    }
  }

  /** The steps of {@link tryAdmitSignalRun}. Once the predecessor's fence may be raised, a refusal must throw. */
  async #admitSignalRun(q: Queryable, args: TryAdmitSignalRunArgs): Promise<TryAdmitSignalRunResult> {
    const { threadId, resourceId, fence, predecessor, resume } = args;

    // Fences come before the thread, as in every fenced write, and in run id order, so two runs replacing
    // each other cannot deadlock.
    let predecessorRaised = false;
    const raisesFirst = !!predecessor && byId(predecessor.fence.runId, fence.runId) < 0;
    if (raisesFirst) predecessorRaised = await this.#raiseFence(q, predecessor.fence);
    await this.#assertUnretiredFence(q, fence);
    if (predecessor && !raisesFirst) predecessorRaised = await this.#raiseFence(q, predecessor.fence);

    const threadNotFound = () =>
      new MastraError({
        id: createStorageErrorId('MYSQL', 'TRY_ADMIT_SIGNAL_RUN', 'THREAD_NOT_FOUND'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: `Thread ${threadId} not found for resource ${resourceId}`,
        details: { threadId, resourceId },
      });
    const thread = await this.#lockSignalThread(q, threadId);
    if (!thread) throw threadNotFound();

    // Before the resource check: a run may resume after its thread moved to another resource.
    const holder = thread.signalRunId;
    if (holder === fence.runId) throw new SignalRunAdmissionRollback({ acquired: true });
    if (thread.resourceId !== resourceId) throw threadNotFound();

    const canAdmit = predecessor ? predecessorRaised && holder === predecessor.fence.runId : holder === null;
    if (!canAdmit) throw new SignalRunAdmissionRollback({ acquired: false, holder });

    const pendingId = pendingQueueThreadId(threadId);
    const queuedId = queuedQueueThreadId(threadId);
    if (predecessor) await this.#settleTakenSignals(q, threadId, predecessor.consumedIds, true);
    await this.#moveSignals(q, queuedId, pendingId);
    await q.execute(`UPDATE ${THREADS} SET signalRunId = ? WHERE id = ?`, [fence.runId, threadId]);
    // None of these was sent to this run, so they wait for its close.
    if (resume) await this.#moveSignals(q, pendingId, queuedId);

    const inputIds = [...new Set(args.inputIds)];
    if (inputIds.length > 0) {
      const waiting = await this.#waitingSignalIds(q, threadId, inputIds);
      if (waiting.size < inputIds.length) {
        throw new SignalRunAdmissionRollback({ acquired: false, holder, inputGone: true });
      }
      await forIdBatches(inputIds, (placeholders, batch) =>
        q.execute(`UPDATE ${MESSAGES} SET thread_id = ? WHERE id IN (${placeholders})`, [
          takenQueueThreadId(threadId),
          ...batch,
        ]),
      );
    }
    return { acquired: true };
  }

  async #assertUnretiredFence(q: Queryable, fence: RunFence): Promise<void> {
    const [rows] = await q.execute<RowDataPacket[]>(
      `SELECT generation, ${OWNER_ID} AS ownerId, ${RETIRED_AT} AS retiredAt FROM ${RUN_FENCES_TABLE} WHERE ${RUN_ID} = ? FOR SHARE`,
      [fence.runId],
    );
    const row = rows[0];
    const current = row && { generation: Number(row.generation), ownerId: String(row.ownerId) };
    if (!matchesRunFence(current, fence) || row!.retiredAt !== null) {
      throw new RunFenceConflictError(fence, 'tryAdmitSignalRun');
    }
  }

  /** Rejects a claim or close whose fence is another run's, or no longer `runId`'s current one. */
  async #assertSignalFence(q: Queryable, fence: RunFence | undefined, runId: string, operation: string): Promise<void> {
    if (!fence) return;
    if (fence.runId !== runId) throw new RunFenceConflictError(fence, operation);
    await assertRunFence(q, RUN_FENCES_TABLE, fence, operation);
  }

  override async getSignalRun({ threadId }: { threadId: string }): Promise<string | null> {
    assertNotQueueThreadId(threadId, 'getSignalRun');
    try {
      const [rows] = await this.pool.execute<RowDataPacket[]>(`SELECT signalRunId FROM ${THREADS} WHERE id = ?`, [
        threadId,
      ]);
      return rows[0]?.signalRunId ?? null;
    } catch (error) {
      throw this.#signalError('GET_SIGNAL_RUN', error, { threadId });
    }
  }

  override async enqueuePendingSignal({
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
    const content = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
    const createdAt = transformToSqlValue(message.createdAt ? new Date(message.createdAt) : new Date());

    try {
      return await inTransaction(this.pool, async q => {
        const checksThread = toRunId !== undefined || queued;
        const thread = checksThread ? await this.#lockSignalThread(q, threadId, 'SHARE') : undefined;
        if (toRunId !== undefined) {
          if (!thread || thread.resourceId !== resourceId) return 'thread-not-found';
          if (thread.signalRunId !== toRunId) return 'run-closed';
        }
        // The run read here is still the signal run when this commits, so its end releases the queued row.
        const queueId = queued && thread?.signalRunId ? queuedQueueThreadId(threadId) : pendingQueueThreadId(threadId);
        // The row has no resource until the save moves it to its thread. A stored row is left as it is.
        await q.execute(
          `INSERT INTO ${MESSAGES} (id, thread_id, content, role, type, createdAt) VALUES (?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE id = id`,
          [message.id, queueId, content, message.role, message.type ?? 'v2', createdAt],
        );
        return 'accepted';
      });
    } catch (error) {
      throw this.#signalError('ENQUEUE_PENDING_SIGNAL', error, { threadId, messageId: message.id });
    }
  }

  override async claimPendingSignals({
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
    try {
      return await inTransaction(this.pool, async q => {
        await this.#assertSignalFence(q, fence, runId, 'claimPendingSignals');
        const thread = await this.#lockSignalThread(q, threadId);
        if (thread?.signalRunId !== runId) return [];
        await this.#moveSignals(q, pendingQueueThreadId(threadId), takenQueueThreadId(threadId));
        // Includes rows of a run that ended without its close: taken rows belong to the thread.
        const [rows] = await q.execute<RowDataPacket[]>(
          `SELECT id, thread_id, content, role, type, createdAt, resourceId FROM ${MESSAGES} WHERE thread_id = ? AND ${QUEUED}`,
          [takenQueueThreadId(threadId)],
        );
        const consumed = new Set(consumedIds);
        return this.#toSignalMessages(
          threadId,
          thread.resourceId,
          rows.filter(row => !consumed.has(row.id)),
        );
      });
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#signalError('CLAIM_PENDING_SIGNALS', error, { threadId, runId });
    }
  }

  override async closeSignalRun({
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
    try {
      await inTransaction(this.pool, async q => {
        await this.#assertSignalFence(q, fence, runId, 'closeSignalRun');
        const thread = await this.#lockSignalThread(q, threadId);
        const isSignalRun = thread?.signalRunId === runId;
        // The run that replaced this one settled its rows, and a row still taken belongs to that run.
        // Without a fence, a late close still deletes what its run consumed.
        if (fence && !isSignalRun) return;
        await this.#settleTakenSignals(q, threadId, consumedIds, isSignalRun);
        if (!isSignalRun) return;
        await this.#moveSignals(q, queuedQueueThreadId(threadId), pendingQueueThreadId(threadId));
        await q.execute(`UPDATE ${THREADS} SET signalRunId = NULL WHERE id = ?`, [threadId]);
      });
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#signalError('CLOSE_SIGNAL_RUN', error, { threadId, runId });
    }
  }

  /** Deletes the taken rows a run consumed and, with `release`, gives the others back as pending. */
  async #settleTakenSignals(q: Queryable, threadId: string, consumedIds: string[], release: boolean): Promise<void> {
    const takenThreadId = takenQueueThreadId(threadId);
    const [rows] = await q.execute<RowDataPacket[]>(
      `SELECT id FROM ${MESSAGES} WHERE thread_id = ? AND ${QUEUED} FOR UPDATE`,
      [takenThreadId],
    );
    const consumed = new Set(consumedIds);
    const settled = rows.map(row => String(row.id)).filter(id => consumed.has(id));
    await forIdBatches(settled, (placeholders, batch) =>
      q.execute(`DELETE FROM ${MESSAGES} WHERE id IN (${placeholders})`, batch),
    );
    if (release) await this.#moveSignals(q, takenThreadId, pendingQueueThreadId(threadId));
  }

  override async cancelPendingSignals({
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
    try {
      return await inTransaction(this.pool, async q => {
        const thread = await this.#lockSignalThread(q, threadId);
        if (forRunId !== undefined && thread?.signalRunId && thread.signalRunId !== forRunId) return [];
        const cancelled = [...(await this.#waitingSignalIds(q, threadId, ids))];
        await forIdBatches(cancelled, (placeholders, batch) =>
          q.execute(`DELETE FROM ${MESSAGES} WHERE id IN (${placeholders})`, batch),
        );
        return cancelled;
      });
    } catch (error) {
      throw this.#signalError('CANCEL_PENDING_SIGNALS', error, { threadId });
    }
  }

  override async listPendingSignals({ threadId }: { threadId: string }): Promise<MastraDBMessage[]> {
    assertNotQueueThreadId(threadId, 'listPendingSignals');
    try {
      // One statement, so the rows and the thread's resource come from one snapshot.
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT m.id, m.thread_id, m.content, m.role, m.type, m.createdAt, t.resourceId AS threadResourceId
         FROM ${MESSAGES} m LEFT JOIN ${THREADS} t ON t.id = ? WHERE m.thread_id IN (?, ?) AND ${QUEUED}`,
        [threadId, pendingQueueThreadId(threadId), queuedQueueThreadId(threadId)],
      );
      return this.#toSignalMessages(threadId, rows[0]?.threadResourceId, rows);
    } catch (error) {
      throw this.#signalError('LIST_PENDING_SIGNALS', error, { threadId });
    }
  }

  async getResourceById({ resourceId }: { resourceId: string }): Promise<StorageResourceType | null> {
    try {
      const row = await this.operations.load<ResourceRow>({
        tableName: TABLE_RESOURCES,
        keys: { id: resourceId },
      });
      return row ? this.mapResource(row) : null;
    } catch (error) {
      throw new MastraError(
        {
          id: 'MYSQL_MEMORY_GET_RESOURCE_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { resourceId },
        },
        error,
      );
    }
  }

  async #insertResource(q: Queryable, resource: StorageResourceType): Promise<void> {
    const metadataValue =
      resource.metadata === undefined || resource.metadata === null ? null : JSON.stringify(resource.metadata);
    const statement = prepareStatement({
      tableName: TABLE_RESOURCES,
      record: {
        id: resource.id,
        workingMemory: resource.workingMemory ?? null,
        metadata: metadataValue,
        createdAt: resource.createdAt ?? new Date(),
        updatedAt: resource.updatedAt ?? new Date(),
      },
    });
    await q.execute(statement.sql, statement.args);
  }

  async saveResource({ resource }: { resource: StorageResourceType }): Promise<StorageResourceType> {
    try {
      await this.#insertResource(this.pool, resource);
      return resource;
    } catch (error) {
      throw new MastraError(
        {
          id: 'MYSQL_MEMORY_SAVE_RESOURCE_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { resourceId: resource.id },
        },
        error,
      );
    }
  }

  override async mergeResourceWorkingMemory({
    resourceId,
    merge,
  }: {
    resourceId: string;
    merge: (existing: string | undefined) => string;
  }): Promise<StorageResourceType> {
    const table = formatTableName(TABLE_RESOURCES);
    const callbackError: { error?: unknown } = {};
    try {
      return await inTransaction(this.pool, async q => {
        await this.#assertFence(q, undefined, 'mergeResourceWorkingMemory');
        const now = new Date();
        const timestamp = transformToSqlValue(now);
        // Creates the row or locks the stored one, so concurrent first writes both lock the same row.
        await q.execute(
          `INSERT INTO ${table} (id, metadata, createdAt, updatedAt) VALUES (?, '{}', ?, ?) ON DUPLICATE KEY UPDATE id = id`,
          [resourceId, timestamp, timestamp],
        );
        const [rows] = await q.execute<RowDataPacket[]>(`SELECT * FROM ${table} WHERE id = ? FOR UPDATE`, [resourceId]);
        const existing = this.mapResource(rows[0] as ResourceRow);
        let workingMemory: string;
        try {
          workingMemory = merge(existing.workingMemory);
        } catch (error) {
          callbackError.error = error;
          throw error;
        }
        await q.execute(`UPDATE ${table} SET workingMemory = ?, updatedAt = ? WHERE id = ?`, [
          workingMemory,
          timestamp,
          resourceId,
        ]);
        return { ...existing, workingMemory, updatedAt: now };
      });
    } catch (error) {
      if (error === callbackError.error || error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MYSQL', 'MERGE_RESOURCE_WORKING_MEMORY', 'FAILED'),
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
    try {
      let existing = await this.getResourceById({ resourceId });

      if (!existing) {
        const now = new Date();
        const created = { workingMemory: workingMemory ?? '', metadata: metadata ?? {} };
        const values = [
          resourceId,
          created.workingMemory,
          JSON.stringify(created.metadata),
          transformToSqlValue(now),
          transformToSqlValue(now),
        ];
        try {
          await this.#fenced(fence, 'updateResource', q =>
            q.execute(
              `INSERT INTO ${formatTableName(TABLE_RESOURCES)} (id, workingMemory, metadata, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)`,
              values,
            ),
          );
          return { id: resourceId, ...created, createdAt: now, updatedAt: now };
        } catch (error) {
          if ((error as { code?: string }).code !== 'ER_DUP_ENTRY') throw error;
          // Another process created the resource after the read above.
          existing = (await this.getResourceById({ resourceId }))!;
        }
      }

      const mergedMetadata =
        metadata !== undefined ? { ...(existing.metadata ?? {}), ...(metadata ?? {}) } : existing.metadata;
      const metadataValue =
        metadata !== undefined ? (metadata === null ? null : JSON.stringify(mergedMetadata ?? {})) : undefined;

      const statement = prepareUpdateStatement({
        tableName: TABLE_RESOURCES,
        keys: { id: resourceId },
        updates: {
          ...(workingMemory !== undefined ? { workingMemory } : {}),
          ...(metadataValue !== undefined ? { metadata: metadataValue } : {}),
          updatedAt: new Date(),
        },
      });
      await this.#fenced(fence, 'updateResource', q => q.execute(statement.sql, statement.args));
      const updated = await this.getResourceById({ resourceId });
      if (!updated) {
        throw new MastraError({
          id: createStorageErrorId('MYSQL', 'UPDATE_RESOURCE', 'NOT_FOUND_AFTER_UPDATE'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.SYSTEM,
          text: `Resource ${resourceId} not found after update`,
          details: { resourceId },
        });
      }
      return updated;
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: 'MYSQL_MEMORY_UPDATE_RESOURCE_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { resourceId },
        },
        error,
      );
    }
  }

  // ============================================
  // Observational Memory Methods
  // ============================================

  async getObservationalMemory(threadId: string | null, resourceId: string): Promise<ObservationalMemoryRecord | null> {
    try {
      const lookupKey = this.getOMKey(threadId, resourceId);
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT * FROM ${OM_TABLE_QUOTED} WHERE ${omCol('lookupKey')} = ? ORDER BY ${OM_HEAD_ORDER} LIMIT 1`,
        [lookupKey],
      );
      if (!rows || rows.length === 0) return null;
      return this.parseOMRow(rows[0]);
    } catch (error) {
      rethrowOrWrapOM(error, '', 'GET_OBSERVATIONAL_MEMORY', { threadId, resourceId });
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
      const safeLimit = Math.max(1, Math.floor(Number(limit)) || 10);

      const conditions: string[] = [`${omCol('lookupKey')} = ?`];
      const params: any[] = [lookupKey];

      if (options?.recordId !== undefined) {
        conditions.push(`${omCol('id')} = ?`);
        params.push(options.recordId);
      }
      if (options?.from) {
        conditions.push(`${omCol('createdAt')} >= ?`);
        params.push(transformToSqlValue(options.from));
      }
      if (options?.to) {
        conditions.push(`${omCol('createdAt')} <= ?`);
        params.push(transformToSqlValue(options.to));
      }

      if (options?.groupId !== undefined) {
        conditions.push(`(LOCATE(CAST(? AS BINARY), CAST(${omCol('activeObservations')} AS BINARY)) > 0 OR EXISTS (
          SELECT 1 FROM JSON_TABLE(${omCol('bufferedObservationChunks')}, '$[*]'
            COLUMNS (observations LONGTEXT PATH '$.observations')) AS chunk
          WHERE LOCATE(CAST(? AS BINARY), CAST(chunk.observations AS BINARY)) > 0
        ))`);
        const prefix = `<observation-group id="${options.groupId}"`;
        params.push(prefix, prefix);
      }
      if (options?.beforeGeneration !== undefined) {
        conditions.push(`${omCol('generationCount')} < ?`);
        params.push(options.beforeGeneration);
      }
      if (options?.afterGeneration !== undefined) {
        conditions.push(`${omCol('generationCount')} > ?`);
        params.push(options.afterGeneration);
      }
      const direction = options?.sortDirection === 'ASC' ? 'ASC' : 'DESC';
      const whereClause = conditions.join(' AND ');
      let sql = `SELECT * FROM ${OM_TABLE_QUOTED} WHERE ${whereClause} ORDER BY ${omCol('generationCount')} ${direction}, ${omCol('createdAt')} ASC, id ASC LIMIT ${safeLimit}`;

      if (options?.offset != null && options.offset > 0) {
        sql += ` OFFSET ${options.offset}`;
      }

      const [rows] = await this.pool.execute<RowDataPacket[]>(sql, params);
      if (!rows) return [];
      return rows.map(row => this.parseOMRow(row));
    } catch (error) {
      rethrowOrWrapOM(error, '', 'GET_OBSERVATIONAL_MEMORY_HISTORY', { threadId, resourceId, limit });
    }
  }

  async initializeObservationalMemory(input: CreateObservationalMemoryInput): Promise<ObservationalMemoryRecord> {
    try {
      const lookupKey = this.getOMKey(input.threadId, input.resourceId);
      // Never reused: a write addressed to a cleared record must not land on its successor.
      const id = globalThis.crypto.randomUUID();
      const now = new Date();

      const existing = await this.getObservationalMemory(input.threadId, input.resourceId);
      if (existing) return existing;

      const nowSql = transformToSqlValue(now);
      const cols = [
        'id',
        'lookupKey',
        'scope',
        'resourceId',
        'threadId',
        'activeObservations',
        'activeObservationsPendingUpdate',
        'originType',
        'config',
        'generationCount',
        'lastObservedAt',
        'lastReflectionAt',
        'pendingMessageTokens',
        'totalTokensObserved',
        'observationTokenCount',
        'isObserving',
        'isReflecting',
        'isBufferingObservation',
        'isBufferingReflection',
        'lastBufferedAtTokens',
        'lastBufferedAtTime',
        'observedTimezone',
        'createdAt',
        'updatedAt',
        'supersededBy',
      ]
        .map(omCol)
        .join(', ');
      const placeholders = Array.from({ length: 25 }, () => '?').join(', ');

      // A named lock keeps concurrent initializers (any process) to one record: each re-checks
      // for a live record while holding it, and the insert commits before it is released.
      const lockName = `mastra_om_init:${createHash('sha256').update(lookupKey).digest('hex').slice(0, 40)}`;
      const connection = await this.pool.getConnection();
      try {
        const [lockRows] = await connection.query<RowDataPacket[]>('SELECT GET_LOCK(?, ?) AS acquired', [
          lockName,
          OM_INIT_LOCK_TIMEOUT_SECONDS,
        ]);
        if (Number(lockRows[0]?.acquired) !== 1) {
          throw new Error(`Timed out waiting for the observational memory initialization lock for ${lookupKey}`);
        }
        try {
          const [liveRows] = await connection.query<RowDataPacket[]>(
            `SELECT 1 FROM ${OM_TABLE_QUOTED} WHERE ${omCol('lookupKey')} = ? AND ${omCol('supersededBy')} IS NULL LIMIT 1`,
            [lookupKey],
          );
          if (liveRows.length === 0) {
            await connection.execute(`INSERT INTO ${OM_TABLE_QUOTED} (${cols}) VALUES (${placeholders})`, [
              id,
              lookupKey,
              input.scope,
              input.resourceId,
              input.threadId || null,
              '',
              null,
              'initial',
              JSON.stringify(input.config),
              0,
              null,
              null,
              0,
              0,
              0,
              false,
              false,
              false,
              false,
              0,
              null,
              input.observedTimezone || null,
              nowSql,
              nowSql,
              null,
            ]);
          }
        } finally {
          await connection.query('SELECT RELEASE_LOCK(?)', [lockName]);
        }
      } finally {
        connection.release();
      }

      // Whoever inserted first (this call or a concurrent one), the head is now the answer.
      const head = await this.getObservationalMemory(input.threadId, input.resourceId);
      if (!head) throwOMNotFound(id, 'INITIALIZE_OBSERVATIONAL_MEMORY');
      return head;
    } catch (error) {
      rethrowOrWrapOM(error, '', 'INITIALIZE_OBSERVATIONAL_MEMORY', {
        threadId: input.threadId,
        resourceId: input.resourceId,
      });
    }
  }

  async updateActiveObservations(input: UpdateActiveObservationsInput): Promise<void> {
    assertActiveObservationsApplied(await this.commitActiveObservations(input), input.id);
  }

  async commitActiveObservations(input: UpdateActiveObservationsInput): Promise<UpdateActiveObservationsResult> {
    try {
      const observedMessageIdsJson = input.observedMessageIds ? JSON.stringify(input.observedMessageIds) : null;

      return await this.withOMTransaction(async connection => {
        const row = await this.lockOMRow(connection, input.id);
        if (!row) throwOMNotFound(input.id, 'UPDATE_ACTIVE_OBSERVATIONS');
        if (row.supersededBy) return { applied: false, reason: 'retired' as const };
        if (
          input.expectedActiveObservations !== undefined &&
          input.expectedActiveObservations !== ((row.activeObservations as string) || '')
        ) {
          return { applied: false, reason: 'conflict' as const };
        }

        // The cursor never moves backward.
        const lastObservedAt = maxObservationCursor(parseDateTime(row.lastObservedAt), input.lastObservedAt)!;
        await connection.execute(
          `UPDATE ${OM_TABLE_QUOTED} SET
            ${omCol('activeObservations')} = ?,
            ${omCol('lastObservedAt')} = ?,
            ${omCol('pendingMessageTokens')} = 0,
            ${omCol('observationTokenCount')} = ?,
            ${omCol('totalTokensObserved')} = ${omCol('totalTokensObserved')} + ?,
            ${omCol('observedMessageIds')} = ?,
            ${omCol('updatedAt')} = ?
          WHERE ${omCol('id')} = ?`,
          [
            input.observations,
            transformToSqlValue(lastObservedAt),
            input.tokenCount,
            input.tokenCount,
            observedMessageIdsJson,
            transformToSqlValue(new Date()),
            input.id,
          ],
        );
        return { applied: true };
      }, 'commitActiveObservations');
    } catch (error) {
      rethrowOrWrapOM(error, input.id, 'UPDATE_ACTIVE_OBSERVATIONS');
    }
  }

  async createReflectionGeneration(input: CreateReflectionGenerationInput): Promise<ObservationalMemoryRecord> {
    try {
      const { currentRecord } = input;
      return await this.withOMTransaction(async connection => {
        const row = await this.lockOMRow(connection, currentRecord.id);
        if (!row) return currentRecord;
        // A retired snapshot creates nothing; the caller adopts the head.
        if (row.supersededBy) return this.parseOMRow(await this.resolveLiveOMRow(connection, row));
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
        return this.rollOverOMRow(
          connection,
          stored.id,
          plan.observations,
          plan.tokenCount,
          input.newRecordId,
          false,
          currentRecord.metadata,
        );
      }, 'createReflectionGeneration');
    } catch (error) {
      rethrowOrWrapOM(error, input.currentRecord.id, 'CREATE_REFLECTION_GENERATION', {
        currentRecordId: input.currentRecord.id,
      });
    }
  }

  async #insertReflectionGeneration(
    q: Queryable,
    input: CreateReflectionGenerationInput,
  ): Promise<ObservationalMemoryRecord> {
    const id = globalThis.crypto.randomUUID();
    const now = new Date();
    const lookupKey = this.getOMKey(input.currentRecord.threadId, input.currentRecord.resourceId);

    const record: ObservationalMemoryRecord = {
      id,
      scope: input.currentRecord.scope,
      threadId: input.currentRecord.threadId,
      resourceId: input.currentRecord.resourceId,
      createdAt: now,
      updatedAt: now,
      lastObservedAt: input.currentRecord.lastObservedAt,
      originType: 'reflection',
      generationCount: input.currentRecord.generationCount + 1,
      activeObservations: input.reflection,
      totalTokensObserved: input.currentRecord.totalTokensObserved,
      observationTokenCount: input.tokenCount,
      pendingMessageTokens: 0,
      isReflecting: false,
      isObserving: false,
      isBufferingObservation: false,
      isBufferingReflection: false,
      lastBufferedAtTokens: 0,
      lastBufferedAtTime: null,
      config: input.currentRecord.config,
      metadata: input.currentRecord.metadata,
      observedTimezone: input.currentRecord.observedTimezone,
    };

    const nowSql = transformToSqlValue(now);
    const cols = [
      'id',
      'lookupKey',
      'scope',
      'resourceId',
      'threadId',
      'activeObservations',
      'activeObservationsPendingUpdate',
      'originType',
      'config',
      'generationCount',
      'lastObservedAt',
      'lastReflectionAt',
      'pendingMessageTokens',
      'totalTokensObserved',
      'observationTokenCount',
      'isObserving',
      'isReflecting',
      'isBufferingObservation',
      'isBufferingReflection',
      'lastBufferedAtTokens',
      'lastBufferedAtTime',
      'observedTimezone',
      'createdAt',
      'updatedAt',
    ]
      .map(omCol)
      .join(', ');
    const placeholders = Array.from({ length: 24 }, () => '?').join(', ');

    await q.execute(`INSERT INTO ${OM_TABLE_QUOTED} (${cols}) VALUES (${placeholders})`, [
      id,
      lookupKey,
      record.scope,
      record.resourceId,
      record.threadId || null,
      input.reflection,
      null,
      'reflection',
      JSON.stringify(record.config),
      input.currentRecord.generationCount + 1,
      record.lastObservedAt ? transformToSqlValue(record.lastObservedAt) : null,
      nowSql,
      record.pendingMessageTokens,
      record.totalTokensObserved,
      record.observationTokenCount,
      false,
      false,
      false,
      false,
      0,
      null,
      record.observedTimezone || null,
      nowSql,
      nowSql,
    ]);

    return record;
  }

  async setReflectingFlag(id: string, isReflecting: boolean): Promise<void> {
    await this.updateOMFlag(id, 'isReflecting', isReflecting, 'SET_REFLECTING_FLAG');
  }

  async setObservingFlag(id: string, isObserving: boolean): Promise<void> {
    await this.updateOMFlag(id, 'isObserving', isObserving, 'SET_OBSERVING_FLAG');
  }

  async setBufferingObservationFlag(id: string, isBuffering: boolean, lastBufferedAtTokens?: number): Promise<void> {
    try {
      await this.withOMTransaction(async connection => {
        const row = await this.lockOMRow(connection, id);
        if (!row) throwOMNotFound(id, 'SET_BUFFERING_OBSERVATION_FLAG');
        // A retired id is redirected to the head.
        const target = await this.resolveLiveOMRow(connection, row);
        const sets = [
          `${omCol('isBufferingObservation')} = ?`,
          ...(lastBufferedAtTokens !== undefined ? [`${omCol('lastBufferedAtTokens')} = ?`] : []),
          `${omCol('updatedAt')} = ?`,
        ].join(', ');
        await connection.execute(`UPDATE ${OM_TABLE_QUOTED} SET ${sets} WHERE ${omCol('id')} = ?`, [
          isBuffering,
          ...(lastBufferedAtTokens !== undefined ? [lastBufferedAtTokens] : []),
          transformToSqlValue(new Date()),
          target.id,
        ]);
      });
    } catch (error) {
      rethrowOrWrapOM(error, id, 'SET_BUFFERING_OBSERVATION_FLAG');
    }
  }

  async setBufferingReflectionFlag(id: string, isBuffering: boolean): Promise<void> {
    await this.updateOMFlag(id, 'isBufferingReflection', isBuffering, 'SET_BUFFERING_REFLECTION_FLAG');
  }

  async clearObservationalMemory(threadId: string | null, resourceId: string): Promise<void> {
    try {
      const lookupKey = this.getOMKey(threadId, resourceId);
      await this.pool.execute(`DELETE FROM ${OM_TABLE_QUOTED} WHERE ${omCol('lookupKey')} = ?`, [lookupKey]);
    } catch (error) {
      rethrowOrWrapOM(error, '', 'CLEAR_OBSERVATIONAL_MEMORY', { threadId, resourceId });
    }
  }

  async setPendingMessageTokens(id: string, tokenCount: number): Promise<void> {
    try {
      await this.withOMTransaction(async connection => {
        const row = await this.lockOMRow(connection, id);
        if (!row) throwOMNotFound(id, 'SET_PENDING_MESSAGE_TOKENS');
        // A retired id is redirected to the head.
        const target = await this.resolveLiveOMRow(connection, row);
        await connection.execute(
          `UPDATE ${OM_TABLE_QUOTED} SET
            ${omCol('pendingMessageTokens')} = ?,
            ${omCol('updatedAt')} = ?
          WHERE ${omCol('id')} = ?`,
          [tokenCount, transformToSqlValue(new Date()), target.id],
        );
      });
    } catch (error) {
      rethrowOrWrapOM(error, id, 'SET_PENDING_MESSAGE_TOKENS');
    }
  }

  async updateBufferedObservations(input: UpdateBufferedObservationsInput): Promise<void> {
    await this.appendBufferedObservations(input);
  }

  async appendBufferedObservations(input: UpdateBufferedObservationsInput): Promise<UpdateBufferedObservationsResult> {
    try {
      const newChunk: BufferedObservationChunk = {
        id: `ombuf-${globalThis.crypto.randomUUID()}`,
        cycleId: input.chunk.cycleId,
        observations: input.chunk.observations,
        tokenCount: input.chunk.tokenCount,
        messageIds: input.chunk.messageIds,
        messageTokens: input.chunk.messageTokens,
        lastObservedAt: input.chunk.lastObservedAt,
        createdAt: new Date(),
        suggestedContinuation: input.chunk.suggestedContinuation,
        currentTask: input.chunk.currentTask,
        threadTitle: input.chunk.threadTitle,
        extractedValues: input.chunk.extractedValues,
        extractionFailures: input.chunk.extractionFailures,
      };

      return await this.withOMTransaction(async connection => {
        const row = await this.lockOMRow(connection, input.id);
        if (!row) throwOMNotFound(input.id, 'UPDATE_BUFFERED_OBSERVATIONS');
        // A retired id is redirected to the head.
        const target = await this.resolveLiveOMRow(connection, row);
        const existingChunks = parseBufferedChunks(target.bufferedObservationChunks);

        // Skip a retried append (same cycle) and a chunk the cursor already wholly covers.
        if (
          existingChunks.some(existing => existing.cycleId === input.chunk.cycleId) ||
          isBufferedChunkCoveredByCursor(input.chunk.lastObservedAt, parseDateTime(target.lastObservedAt))
        ) {
          return { persisted: false, recordId: target.id as string };
        }

        // lastBufferedAtTime never moves backward.
        const lastBufferedAtTime = maxObservationCursor(
          parseDateTime(target.lastBufferedAtTime),
          input.lastBufferedAtTime ?? undefined,
        );
        await connection.execute(
          `UPDATE ${OM_TABLE_QUOTED} SET
            ${omCol('bufferedObservationChunks')} = ?,
            ${omCol('lastBufferedAtTime')} = ?,
            ${omCol('updatedAt')} = ?
          WHERE ${omCol('id')} = ?`,
          [
            JSON.stringify([...existingChunks, newChunk]),
            transformToSqlValue(lastBufferedAtTime),
            transformToSqlValue(new Date()),
            target.id,
          ],
        );
        return { persisted: true, recordId: target.id as string };
      }, 'appendBufferedObservations');
    } catch (error) {
      rethrowOrWrapOM(error, input.id, 'UPDATE_BUFFERED_OBSERVATIONS');
    }
  }

  async swapBufferedToActive(input: SwapBufferedToActiveInput): Promise<SwapBufferedToActiveResult> {
    try {
      return await this.withOMTransaction(async connection => {
        // Lock the record: activation is computed from (and written back to) the stored state.
        const row = await this.lockOMRow(connection, input.id);
        if (!row) throwOMNotFound(input.id, 'SWAP_BUFFERED_TO_ACTIVE');

        const emptyResult: SwapBufferedToActiveResult = {
          chunksActivated: 0,
          messageTokensActivated: 0,
          observationTokensActivated: 0,
          messagesActivated: 0,
          activatedCycleIds: [],
          activatedMessageIds: [],
        };
        // A retired record is frozen: activation reports it and writes nothing.
        if (row.supersededBy) return { ...emptyResult, retired: true };

        // Activation always works on the stored list, so a chunk appended after the caller read
        // the record is never dropped. Caller-provided chunks only override token weights.
        const persistedChunks = parseBufferedChunks(row.bufferedObservationChunks);
        const refreshedWeights = new Map(
          (Array.isArray(input.bufferedChunks) ? input.bufferedChunks : []).map(c => [c.id, c.messageTokens]),
        );
        const chunks = persistedChunks.map(c =>
          refreshedWeights.has(c.id) ? { ...c, messageTokens: refreshedWeights.get(c.id)! } : c,
        );

        if (chunks.length === 0) {
          return emptyResult;
        }

        // Calculate target message tokens to activate
        const retentionFloor = input.messageTokensThreshold * (1 - input.activationRatio);
        const targetMessageTokens = Math.max(0, input.currentPendingTokens - retentionFloor);

        // Find the closest chunk boundary to the target
        let cumulativeMessageTokens = 0;
        let bestOverBoundary = 0;
        let bestOverTokens = 0;
        let bestUnderBoundary = 0;
        let bestUnderTokens = 0;

        for (let i = 0; i < chunks.length; i++) {
          cumulativeMessageTokens += chunks[i]!.messageTokens ?? 0;
          const boundary = i + 1;

          if (cumulativeMessageTokens >= targetMessageTokens) {
            if (bestOverBoundary === 0 || cumulativeMessageTokens < bestOverTokens) {
              bestOverBoundary = boundary;
              bestOverTokens = cumulativeMessageTokens;
            }
          } else if (cumulativeMessageTokens > bestUnderTokens) {
            bestUnderBoundary = boundary;
            bestUnderTokens = cumulativeMessageTokens;
          }
        }

        const maxOvershoot = retentionFloor * 0.95;
        const overshoot = bestOverTokens - targetMessageTokens;
        const remainingAfterOver = input.currentPendingTokens - bestOverTokens;
        const remainingAfterUnder = input.currentPendingTokens - bestUnderTokens;
        const minRemaining = Math.min(1000, retentionFloor);

        let chunksToActivate: number;
        if (input.forceMaxActivation && bestOverBoundary > 0 && remainingAfterOver >= minRemaining) {
          chunksToActivate = bestOverBoundary;
        } else if (bestOverBoundary > 0 && overshoot <= maxOvershoot && remainingAfterOver >= minRemaining) {
          chunksToActivate = bestOverBoundary;
        } else if (bestUnderBoundary > 0 && remainingAfterUnder >= minRemaining) {
          chunksToActivate = bestUnderBoundary;
        } else if (bestOverBoundary > 0) {
          chunksToActivate = bestOverBoundary;
        } else {
          chunksToActivate = 1;
        }

        // Split chunks: activate a stored prefix, keep the rest of the stored list.
        const activatedChunks = chunks.slice(0, chunksToActivate);
        const remainingChunks = persistedChunks.slice(chunksToActivate);

        // Combine activated observations
        const activatedContent = activatedChunks.map(c => c.observations).join('\n\n');
        const activatedTokens = activatedChunks.reduce((sum, c) => sum + c.tokenCount, 0);
        const activatedMessageTokens = activatedChunks.reduce((sum, c) => sum + (c.messageTokens ?? 0), 0);
        const activatedMessageCount = activatedChunks.reduce((sum, c) => sum + c.messageIds.length, 0);
        const activatedCycleIds = activatedChunks.map(c => c.cycleId).filter((cid): cid is string => !!cid);
        const activatedMessageIds = activatedChunks.flatMap(c => c.messageIds ?? []);

        // Derive lastObservedAt from the latest activated chunk; the stored cursor never moves
        // backward (a sync observation may already be past this chunk).
        const latestChunk = activatedChunks[activatedChunks.length - 1];
        const derivedLastObservedAt =
          input.lastObservedAt ?? (latestChunk?.lastObservedAt ? new Date(latestChunk.lastObservedAt) : new Date());
        const lastObservedAt = maxObservationCursor(parseDateTime(row.lastObservedAt), derivedLastObservedAt)!;

        // Get existing values
        const existingActive = (row.activeObservations as string) || '';
        const existingTokenCount = Number(row.observationTokenCount || 0);

        // Calculate new values
        const newActive = existingActive ? `${existingActive}\n\n${activatedContent}` : activatedContent;
        const newTokenCount = existingTokenCount + activatedTokens;

        // Decrement pending message tokens (clamped to zero)
        const existingPending = Number(row.pendingMessageTokens || 0);
        const newPending = Math.max(0, existingPending - activatedMessageTokens);

        await connection.execute(
          `UPDATE ${OM_TABLE_QUOTED} SET
            ${omCol('activeObservations')} = ?,
            ${omCol('observationTokenCount')} = ?,
            ${omCol('pendingMessageTokens')} = ?,
            ${omCol('bufferedObservationChunks')} = ?,
            ${omCol('lastObservedAt')} = ?,
            ${omCol('updatedAt')} = ?
          WHERE ${omCol('id')} = ?`,
          [
            newActive,
            newTokenCount,
            newPending,
            remainingChunks.length > 0 ? JSON.stringify(remainingChunks) : null,
            transformToSqlValue(lastObservedAt),
            transformToSqlValue(new Date()),
            input.id,
          ],
        );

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
      }, 'swapBufferedToActive');
    } catch (error) {
      rethrowOrWrapOM(error, input.id, 'SWAP_BUFFERED_TO_ACTIVE');
    }
  }

  async updateBufferedReflection(input: UpdateBufferedReflectionInput): Promise<void> {
    try {
      const nowSql = transformToSqlValue(new Date());
      const br = omCol('bufferedReflection');

      const [result] = await this.#fenced(undefined, 'updateBufferedReflection', q =>
        q.execute(
          `UPDATE ${OM_TABLE_QUOTED} SET
          ${br} = CASE
            WHEN ${br} IS NOT NULL AND ${br} != ''
            THEN CONCAT(${br}, CHAR(10), CHAR(10), ?)
            ELSE ?
          END,
          ${omCol('bufferedReflectionTokens')} = COALESCE(${omCol('bufferedReflectionTokens')}, 0) + ?,
          ${omCol('bufferedReflectionInputTokens')} = COALESCE(${omCol('bufferedReflectionInputTokens')}, 0) + ?,
          ${omCol('reflectedObservationLineCount')} = ?,
          ${omCol('updatedAt')} = ?
        WHERE ${omCol('id')} = ?`,
          [
            input.reflection,
            input.reflection,
            input.tokenCount,
            input.inputTokenCount,
            input.reflectedObservationLineCount,
            nowSql,
            input.id,
          ],
        ),
      );

      if ((result as ResultSetHeader).affectedRows === 0) {
        throwOMNotFound(input.id, 'UPDATE_BUFFERED_REFLECTION');
      }
    } catch (error) {
      rethrowOrWrapOM(error, input.id, 'UPDATE_BUFFERED_REFLECTION');
    }
  }

  async swapBufferedReflectionToActive(input: SwapBufferedReflectionToActiveInput): Promise<ObservationalMemoryRecord> {
    try {
      const { currentRecord } = input;
      return await this.withOMTransaction(async connection => {
        const row = await this.lockOMRow(connection, currentRecord.id);
        if (!row) return currentRecord;
        // A retired snapshot creates nothing; the caller adopts the head.
        if (row.supersededBy) return this.parseOMRow(await this.resolveLiveOMRow(connection, row));
        const stored = this.parseOMRow(row);

        const bufferedReflection = stored.bufferedReflection || '';
        if (!bufferedReflection) {
          throw new MastraError({
            id: createStorageErrorId('MYSQL', 'SWAP_BUFFERED_REFLECTION_TO_ACTIVE', 'NO_CONTENT'),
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

        const successor = await this.rollOverOMRow(
          connection,
          stored.id,
          newObservations,
          tokenCount,
          input.newRecordId,
          true,
        );
        return withBufferedReflectionVerified(successor, currentRecord);
      }, 'swapBufferedReflectionToActive');
    } catch (error) {
      rethrowOrWrapOM(error, input.currentRecord.id, 'SWAP_BUFFERED_REFLECTION_TO_ACTIVE');
    }
  }

  /**
   * Runs `fn` in one transaction on a dedicated connection. Every OM lifecycle write locks its
   * target row by primary key (`SELECT … FOR UPDATE`, a record lock — never a range), so the
   * only expected lock conflict is a wait; a deadlock or lock-wait timeout (e.g. against the
   * startup backfill's scan) is retried a bounded number of times.
   */
  private async withOMTransaction<T>(
    fn: (connection: PoolConnection) => Promise<T>,
    fencedOperation?: string,
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const connection = await this.pool.getConnection();
      try {
        await connection.beginTransaction();
        if (fencedOperation) await this.#assertFence(connection, undefined, fencedOperation);
        const result = await fn(connection);
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback().catch(() => {});
        if (attempt < OM_MAX_TRANSACTION_ATTEMPTS && isRetryableLockError(error)) continue;
        throw error;
      } finally {
        connection.release();
      }
    }
  }

  /** Row-locks one OM record by primary key for the rest of the transaction. */
  private async lockOMRow(connection: PoolConnection, id: string): Promise<RowDataPacket | null> {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT * FROM ${OM_TABLE_QUOTED} WHERE ${omCol('id')} = ? FOR UPDATE`,
      [id],
    );
    return rows?.[0] ?? null;
  }

  /**
   * The live, row-locked record a lifecycle write aimed at `row` lands on: `row` itself while
   * live, otherwise the head. The head is found with a plain (non-locking, so no range locks)
   * canonical head read, then locked by primary key. Under REPEATABLE READ that read can predate
   * a rollover committed after this transaction started; the locking read sees the latest
   * committed row, so a head retired since is followed through `supersededBy` (bounded).
   */
  private async resolveLiveOMRow(connection: PoolConnection, row: RowDataPacket): Promise<RowDataPacket> {
    if (!row.supersededBy) return row;
    const [heads] = await connection.execute<RowDataPacket[]>(
      `SELECT id FROM ${OM_TABLE_QUOTED} WHERE ${omCol('lookupKey')} = ? ORDER BY ${OM_HEAD_ORDER} LIMIT 1`,
      [row.lookupKey],
    );
    const headId = (heads?.[0]?.id as string | undefined) ?? (row.supersededBy as string);
    let current: RowDataPacket = (await this.lockOMRow(connection, headId)) ?? row;
    for (let hop = 0; current.supersededBy; hop++) {
      const next = hop < OM_MAX_HEAD_HOPS ? await this.lockOMRow(connection, current.supersededBy as string) : null;
      if (!next) {
        throw new MastraError({
          id: createStorageErrorId('MYSQL', 'RESOLVE_OBSERVATIONAL_MEMORY_HEAD', 'FAILED'),
          text: `Observational memory record ${row.id} is superseded but no live head was found`,
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: row.id as string },
        });
      }
      current = next;
    }
    return current;
  }

  /**
   * Create the next generation from the stored (live, row-locked) record and retire the stored
   * record in the same transaction. Carried columns are copied in SQL from the stored row, so
   * nothing round-trips through a client-side date conversion. Buffered chunks move to the new
   * generation; the cursor, buffering markers, flags, and counters carry over; buffered
   * reflection state does not (and is cleared on the retired row after a buffered swap).
   */
  private async rollOverOMRow(
    connection: PoolConnection,
    storedId: string,
    observations: string,
    tokenCount: number,
    newRecordId: string | undefined,
    clearBufferedReflection: boolean,
    snapshotMetadata?: Record<string, unknown>,
  ): Promise<ObservationalMemoryRecord> {
    const id = newRecordId ?? globalThis.crypto.randomUUID();
    const nowSql = transformToSqlValue(new Date());
    const c = omCol;
    // The caller's staged metadata (the durable observation cursor) is newer than the stored copy.
    const metadataPatch = snapshotMetadata ? JSON.stringify(snapshotMetadata) : null;
    await connection.execute(
      `INSERT INTO ${OM_TABLE_QUOTED} (
        ${c('id')}, ${c('lookupKey')}, ${c('scope')}, ${c('resourceId')}, ${c('threadId')},
        ${c('activeObservations')}, ${c('activeObservationsPendingUpdate')},
        ${c('originType')}, ${c('config')}, ${c('generationCount')}, ${c('lastObservedAt')}, ${c('lastReflectionAt')},
        ${c('pendingMessageTokens')}, ${c('totalTokensObserved')}, ${c('observationTokenCount')}, ${c('bufferedObservationChunks')},
        ${c('isObserving')}, ${c('isReflecting')}, ${c('isBufferingObservation')}, ${c('isBufferingReflection')},
        ${c('lastBufferedAtTokens')}, ${c('lastBufferedAtTime')},
        ${c('observedTimezone')}, ${c('metadata')}, ${c('supersededBy')}, ${c('createdAt')}, ${c('updatedAt')}
      )
      SELECT
        ?, ${c('lookupKey')}, ${c('scope')}, ${c('resourceId')}, ${c('threadId')},
        ?, NULL,
        'reflection', ${c('config')}, ${c('generationCount')} + 1, ${c('lastObservedAt')}, ?,
        ${c('pendingMessageTokens')}, ${c('totalTokensObserved')}, ?, ${c('bufferedObservationChunks')},
        false, false, ${c('isBufferingObservation')}, false,
        ${c('lastBufferedAtTokens')}, ${c('lastBufferedAtTime')},
        ${c('observedTimezone')},
        CASE WHEN ? IS NULL THEN ${c('metadata')} ELSE JSON_MERGE_PATCH(COALESCE(${c('metadata')}, '{}'), ?) END,
        NULL, ?, ?
      FROM ${OM_TABLE_QUOTED} WHERE ${c('id')} = ?`,
      [id, observations, nowSql, Math.round(tokenCount), metadataPatch, metadataPatch, nowSql, nowSql, storedId],
    );

    // Retire the stored record: chunks moved, liveness marker set (never cleared).
    const [retired] = await connection.execute(
      `UPDATE ${OM_TABLE_QUOTED} SET
        ${c('supersededBy')} = ?,
        ${c('bufferedObservationChunks')} = NULL,
        ${
          clearBufferedReflection
            ? `${c('bufferedReflection')} = NULL, ${c('bufferedReflectionTokens')} = NULL,
        ${c('bufferedReflectionInputTokens')} = NULL, ${c('reflectedObservationLineCount')} = NULL,`
            : ''
        }
        ${c('updatedAt')} = ?
      WHERE ${c('id')} = ? AND ${c('supersededBy')} IS NULL`,
      [id, nowSql, storedId],
    );
    if ((retired as ResultSetHeader).affectedRows !== 1) {
      throw new MastraError({
        id: createStorageErrorId('MYSQL', 'CREATE_REFLECTION_GENERATION', 'RETIRE_FAILED'),
        text: `Failed to retire observational memory record ${storedId}`,
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details: { id: storedId },
      });
    }

    const inserted = await this.lockOMRow(connection, id);
    if (!inserted) throwOMNotFound(id, 'CREATE_REFLECTION_GENERATION');
    return this.parseOMRow(inserted);
  }

  /**
   * Retire every live row that sorts after its key's canonical head, marking it superseded by
   * the head. Rows retired by older adapter versions (which never set `supersededBy`) become
   * frozen. Only keys with more than one live row are touched; each update embeds the head's
   * ordering key, so a row created by a concurrent rollover (a newer generation) never matches.
   * Runs at READ COMMITTED so the scan takes no gap locks.
   */
  private async backfillSupersededBy(): Promise<void> {
    const [keys] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${omCol('lookupKey')} AS lookupKey FROM ${OM_TABLE_QUOTED}
      WHERE ${omCol('supersededBy')} IS NULL GROUP BY ${omCol('lookupKey')} HAVING COUNT(*) > 1`,
    );
    for (const { lookupKey } of keys ?? []) {
      for (let attempt = 1; ; attempt++) {
        const connection = await this.pool.getConnection();
        try {
          await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
          await connection.beginTransaction();
          await connection.execute(
            `UPDATE ${OM_TABLE_QUOTED} AS r
            JOIN (
              SELECT ${omCol('id')} AS id, ${omCol('generationCount')} AS generationCount, ${omCol('createdAt')} AS createdAt
              FROM ${OM_TABLE_QUOTED} WHERE ${omCol('lookupKey')} = ? ORDER BY ${OM_HEAD_ORDER} LIMIT 1
            ) AS h
            SET r.${omCol('supersededBy')} = h.id
            WHERE r.${omCol('lookupKey')} = ?
              AND r.${omCol('supersededBy')} IS NULL
              AND (
                r.${omCol('generationCount')} < h.generationCount
                OR (r.${omCol('generationCount')} = h.generationCount AND r.${omCol('createdAt')} > h.createdAt)
                OR (r.${omCol('generationCount')} = h.generationCount AND r.${omCol('createdAt')} = h.createdAt AND r.${omCol('id')} > h.id)
              )`,
            [lookupKey, lookupKey],
          );
          await connection.commit();
          break;
        } catch (error) {
          await connection.rollback().catch(() => {});
          if (attempt < OM_MAX_TRANSACTION_ATTEMPTS && isRetryableLockError(error)) continue;
          throw error;
        } finally {
          connection.release();
        }
      }
    }
  }

  private async updateOMFlag(id: string, column: string, value: boolean, operation: string): Promise<void> {
    try {
      const [result] = await this.pool.execute(
        `UPDATE ${OM_TABLE_QUOTED} SET ${omCol(column)} = ?, ${omCol('updatedAt')} = ? WHERE ${omCol('id')} = ?`,
        [value, transformToSqlValue(new Date()), id],
      );

      if ((result as ResultSetHeader).affectedRows === 0) {
        throwOMNotFound(id, operation);
      }
    } catch (error) {
      rethrowOrWrapOM(error, id, operation);
    }
  }

  private getOMKey(threadId: string | null, resourceId: string): string {
    return threadId ? `thread:${threadId}` : `resource:${resourceId}`;
  }

  private parseOMRow(row: any): ObservationalMemoryRecord {
    return {
      id: row.id,
      scope: row.scope,
      threadId: row.threadId || null,
      resourceId: row.resourceId,
      createdAt: parseDateTime(row.createdAt) ?? new Date(),
      updatedAt: parseDateTime(row.updatedAt) ?? new Date(),
      lastObservedAt: row.lastObservedAt ? parseDateTime(row.lastObservedAt) : undefined,
      originType: row.originType || 'initial',
      generationCount: Number(row.generationCount || 0),
      activeObservations: row.activeObservations || '',
      bufferedObservationChunks: parseJSONColumn<BufferedObservationChunk[]>(row.bufferedObservationChunks),
      bufferedObservations: row.activeObservationsPendingUpdate || undefined,
      bufferedObservationTokens: row.bufferedObservationTokens ? Number(row.bufferedObservationTokens) : undefined,
      bufferedMessageIds: undefined,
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
      isReflecting: parseMySQLBool(row.isReflecting),
      isObserving: parseMySQLBool(row.isObserving),
      isBufferingObservation: parseMySQLBool(row.isBufferingObservation),
      isBufferingReflection: parseMySQLBool(row.isBufferingReflection),
      lastBufferedAtTokens:
        typeof row.lastBufferedAtTokens === 'number'
          ? row.lastBufferedAtTokens
          : parseInt(String(row.lastBufferedAtTokens ?? '0'), 10) || 0,
      lastBufferedAtTime: row.lastBufferedAtTime ? (parseDateTime(row.lastBufferedAtTime) ?? null) : null,
      config: parseJSONColumn(row.config) ?? {},
      metadata: parseJSONColumn(row.metadata),
      observedMessageIds: parseJSONColumn<string[]>(row.observedMessageIds),
      observedTimezone: row.observedTimezone || undefined,
      supersededBy: row.supersededBy ?? null,
    };
  }
}
