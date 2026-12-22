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
import type { MastraMessageContentV2 } from '@mastra/core/agent';
import { MessageList } from '@mastra/core/agent';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { MastraDBMessage, StorageThreadType } from '@mastra/core/memory';
import type {
  StorageResourceType,
  StorageListMessagesInput,
  StorageListMessagesByResourceIdInput,
  StorageListMessagesOutput,
  StorageMetadataFilter,
  StorageMetadataFilterValue,
  StorageListThreadsInput,
  StorageListThreadsOutput,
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
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  RunFence,
  StorageColumn,
  TableRetentionPolicy,
  TABLE_NAMES,
} from '@mastra/core/storage';
import {
  assertNotQueueThreadId,
  createStorageErrorId,
  isRunFenceConflictError,
  matchesRunFence,
  MemoryStorage,
  normalizePerPage,
  calculatePagination,
  isQueueThreadId,
  OBSERVATIONAL_MEMORY_TABLE_SCHEMA,
  pendingQueueThreadId,
  queuedQueueThreadId,
  takenQueueThreadId,
  resolveRunFence,
  RunFenceConflictError,
  RUN_FENCING_TABLE_SCHEMAS,
  TABLE_MEMORY_RUN_FENCES,
  TABLE_MESSAGES,
  TABLE_RESOURCES,
  TABLE_THREADS,
  TABLE_SCHEMAS,
  validateStorageMetadataFilter,
} from '@mastra/core/storage';

/**
 * Local constant for the observational memory table name.
 * Defined locally to avoid a static import that crashes on older @mastra/core
 * versions that don't export TABLE_OBSERVATIONAL_MEMORY.
 */
const OM_TABLE = 'mastra_observational_memory' as const;
/** Canonical head order: newest generation, then earliest createdAt, then lowest id. */
const OM_HEAD_ORDER = `"generationCount" DESC, "createdAt" ASC, id ASC`;
/** Lifecycle writes aimed at a retired record follow `supersededBy` to the head at most this many times. */
const OM_MAX_HEAD_HOPS = 3;
/** Optimistic lifecycle writes rerun at most this many times when another process changes the row. */
const OM_MAX_CAS_ATTEMPTS = 10;
const OM_CAS_CONFLICT = Symbol('om-cas-conflict');
/** A stored OM row plus a WHERE fragment matching exactly that row state. */
type OMRow = { record: ObservationalMemoryRecord; guard: { sql: string; args: InValue[] } };
import { parseSqlIdentifier } from '@mastra/core/utils';
import { isInMemoryDatabaseUrl } from '../../../shared/single-connection-client';
import { LibSQLDB, resolveClient } from '../../db';
import type { LibSQLDomainConfig } from '../../db';
import type {
  SqliteClient as Client,
  SqliteInValue as InValue,
  SqliteResultSet,
  SqliteStatement,
  SqliteTransaction as Transaction,
} from '../../db/client';
import { isRemoteClient } from '../../db/client';
import {
  assertRunFence,
  DB_NOW_MS,
  gateOnRunFence,
  inWriteTransaction,
  runFencedBatch,
  withRunFence,
} from '../../db/run-fencing';
import type { RunFenceCheck, SqliteWriter } from '../../db/run-fencing';
import { buildSelectColumns } from '../../db/utils';
import { withClientWriteLock } from '../../db/write-lock';
import { runPrune, resolveTargets } from '../../retention';

/**
 * Queued agent signals live in the messages table without a resource id, under
 * `pendingQueueThreadId(threadId)` until a run takes them and `takenQueueThreadId(threadId)` after,
 * so they are not part of any thread until `saveMessages` moves them to one. The thread's
 * `signalRunId`, not in core's shared schema, is the only run allowed to insert for a run or to
 * claim; `init()` adds it here.
 */
const SIGNAL_THREAD_COLUMNS = {
  signalRunId: { type: 'text', nullable: true },
} satisfies Record<string, StorageColumn>;
/**
 * Context-window branches joined into one `UNION ALL`. SQLite rejects more than 500 compound terms,
 * and each branch binds up to four parameters, so 200 also keeps a batch under the 999-variable cap of older builds.
 */
const INCLUDE_UNION_BATCH_SIZE = 200;
/** The thread's current resource id, read in the same statement as its signal rows. Binds the thread id. */
const THREAD_RESOURCE_ID_COLUMN = `(SELECT "resourceId" FROM "${TABLE_THREADS}" WHERE id = ?) AS "threadResourceId"`;

function addSqliteMetadataFilter(
  conditions: string[],
  params: unknown[],
  metadataFilter: StorageMetadataFilter | undefined,
): void {
  if (!metadataFilter) return;

  for (const [key, value] of Object.entries(metadataFilter)) {
    const path = `$.metadata.${key}`;
    conditions.push(`CASE WHEN json_valid(content) THEN json_type(content, ?) IS NOT NULL ELSE 0 END`);
    params.push(path);
    addSqliteMetadataValuePredicate(conditions, params, path, value);
  }
}

function addSqliteMetadataValuePredicate(
  conditions: string[],
  params: unknown[],
  path: string,
  value: StorageMetadataFilterValue,
): void {
  if (value === null) {
    conditions.push(`CASE WHEN json_valid(content) THEN json_type(content, ?) = 'null' ELSE 0 END`);
    params.push(path);
    return;
  }

  if (typeof value === 'string') {
    conditions.push(
      `CASE WHEN json_valid(content) THEN json_type(content, ?) = 'text' AND json_extract(content, ?) = ? ELSE 0 END`,
    );
    params.push(path, path, value);
    return;
  }

  if (typeof value === 'number') {
    conditions.push(
      `CASE WHEN json_valid(content) THEN json_type(content, ?) IN ('integer', 'real') AND json_extract(content, ?) = ? ELSE 0 END`,
    );
    params.push(path, path, value);
    return;
  }

  conditions.push(
    `CASE WHEN json_valid(content) THEN json_type(content, ?) = ? AND json_extract(content, ?) = ? ELSE 0 END`,
  );
  params.push(path, value ? 'true' : 'false', path, value ? 1 : 0);
}

/**
 * Carries an error thrown by an `updateThreadMetadata` callback past the write retry, which would
 * otherwise rerun the callback on an error that looks like `SQLITE_BUSY`.
 */
class ThreadMetadataCallbackError {
  constructor(readonly cause: unknown) {}
}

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

export class MemoryLibSQL extends MemoryStorage {
  override readonly supportsPartialThreadUpdate = true;
  readonly supportsObservationalMemory = true;
  readonly supportsObservationalMemoryHistorySearch = true;
  override readonly supportsPendingSignals: boolean = true;

  // False for an in-memory database, an embedded replica (`syncUrl`) and a local client passed in, so thread
  // admission never names this store for them and their runs keep the thread lease.
  override get pendingSignalsSharedAcrossProcesses(): boolean {
    return this.#sharedAcrossProcesses;
  }

  /**
   * Retention-eligible tables. `threads`, `messages`, and `resources` all anchor
   * on `createdAt` and are indexed for fast batched deletes. Cascade order is
   * enforced in `prune()` (children before threads), not here.
   *
   * Run fences anchor on `retiredAt` (epoch ms), which stays NULL until the
   * execution holding the fence settles, so a running execution's fence is
   * never pruned.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    messages: { table: TABLE_MESSAGES, column: 'createdAt', indexed: true },
    resources: { table: TABLE_RESOURCES, column: 'createdAt', indexed: true },
    threads: { table: TABLE_THREADS, column: 'createdAt', indexed: true },
    runFences: { table: TABLE_MEMORY_RUN_FENCES, column: 'retiredAt', indexed: true, anchorType: 'epoch-ms' },
  };

  #client: Client;
  #embeddedReplica: boolean;
  #sharedAcrossProcesses: boolean;
  #db: LibSQLDB;

  constructor(config: LibSQLDomainConfig) {
    super();
    const client = resolveClient(config);
    this.#client = client;
    this.#embeddedReplica = config.embeddedReplica === true;
    // `LibSQLStore` passes what it knows of the whole connection config. Built directly, a domain on a url
    // is shared unless the database lives in memory, and a client passed in only when it is remote.
    this.#sharedAcrossProcesses =
      config.sharedAcrossProcesses ?? ('url' in config ? !isInMemoryDatabaseUrl(config.url) : isRemoteClient(client));
    this.#db = new LibSQLDB({
      client,
      maxRetries: config.maxRetries,
      initialBackoffMs: config.initialBackoffMs,
      getLogger: () => this.logger,
    });
  }

  /**
   * Runs a write behind the per-client write lock and retries it on transient SQLite lock
   * errors (`SQLITE_BUSY`), like the shared `LibSQLDB` writes. Each retry re-queues on the lock.
   * `fn` must be safe to rerun: a single statement, a batch, or a transaction that rolls back.
   */
  #write<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    return this.#db.executeWriteOperationWithRetry(() => withClientWriteLock(this.#client, fn), operation);
  }

  /**
   * `#write` for a write that may carry a run fence: with a check, it runs in a write
   * transaction behind the check, and a retry reruns the whole transaction.
   */
  #fencedWrite<T>(
    operation: string,
    check: RunFenceCheck | undefined,
    write: (writer: SqliteWriter) => Promise<T>,
  ): Promise<T> {
    return this.#db.executeWriteOperationWithRetry(() => withRunFence(this.#client, check, write), operation);
  }

  async init(): Promise<void> {
    await this.#db.createTable({ tableName: TABLE_THREADS, schema: TABLE_SCHEMAS[TABLE_THREADS] });
    await this.#db.createTable({ tableName: TABLE_MESSAGES, schema: TABLE_SCHEMAS[TABLE_MESSAGES] });
    await this.#db.createTable({ tableName: TABLE_RESOURCES, schema: TABLE_SCHEMAS[TABLE_RESOURCES] });
    await this.#db.createTable({
      tableName: TABLE_MEMORY_RUN_FENCES as TABLE_NAMES,
      schema: RUN_FENCING_TABLE_SCHEMAS[TABLE_MEMORY_RUN_FENCES],
    });

    // Static import — `await import('@mastra/core/storage')` deadlocks `mastra
    // build` output: bundlers rewrite the dynamic import to point at the entry
    // chunk that statically depends on this file, so the cycle never resolves
    // when storage initializes during module evaluation (#18298). The
    // peerDependency on `@mastra/core` is already `>=1.42.1`, which is the
    // version that introduced `OBSERVATIONAL_MEMORY_TABLE_SCHEMA`, so the
    // older-core compat the dynamic import was guarding against can no longer
    // occur via npm resolution.
    const omSchema = withObservationalMemoryLifecycleColumns(OBSERVATIONAL_MEMORY_TABLE_SCHEMA?.[OM_TABLE]);

    if (omSchema) {
      await this.#db.createTable({
        tableName: OM_TABLE as any,
        schema: omSchema,
      });
      // Add new OM columns for backwards compatibility with existing databases
      await this.#db.alterTable({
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
          'metadata',
          'supersededBy',
        ],
      });
    }
    // Add resourceId column for backwards compatibility
    await this.#db.alterTable({
      tableName: TABLE_MESSAGES,
      schema: TABLE_SCHEMAS[TABLE_MESSAGES],
      ifNotExists: ['resourceId'],
    });
    await this.#db.alterTable({
      tableName: TABLE_THREADS,
      schema: { ...TABLE_SCHEMAS[TABLE_THREADS], ...SIGNAL_THREAD_COLUMNS },
      ifNotExists: Object.keys(SIGNAL_THREAD_COLUMNS),
    });

    await this.#client.batch(
      [
        {
          sql: `CREATE INDEX IF NOT EXISTS idx_messages_thread_created_at ON ${TABLE_MESSAGES} (thread_id, "createdAt")`,
          args: [],
        },
        {
          sql: `CREATE INDEX IF NOT EXISTS idx_messages_thread_resource_created_at ON ${TABLE_MESSAGES} (thread_id, "resourceId", "createdAt")`,
          args: [],
        },
      ],
      'write',
    );

    if (omSchema) {
      // Create index on lookupKey for efficient OM queries
      await this.#client.execute({
        sql: `CREATE INDEX IF NOT EXISTS idx_om_lookup_key ON "${OM_TABLE}" ("lookupKey")`,
        args: [],
      });
      await this.#backfillSupersededBy();
    }
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.init();

    await this.#db.deleteData({ tableName: TABLE_MESSAGES });
    await this.#db.deleteData({ tableName: TABLE_THREADS });
    await this.#db.deleteData({ tableName: TABLE_RESOURCES });
    if (OM_TABLE) {
      await this.#db.deleteData({ tableName: OM_TABLE as any });
    }
    await this.#db.deleteData({ tableName: TABLE_MEMORY_RUN_FENCES as TABLE_NAMES });
  }

  override supportsRunFencing(): boolean {
    return true;
  }

  override async raiseRunFence(fence: RunFence): Promise<boolean> {
    try {
      return await this.#db.executeWriteOperationWithRetry(
        () => inWriteTransaction(this.#client, tx => this.#raiseFenceIn(tx, fence)),
        'raiseRunFence',
      );
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'RAISE_RUN_FENCE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runId: fence.runId },
        },
        error,
      );
    }
  }

  /** {@link raiseRunFence} inside a write transaction. */
  async #raiseFenceIn(tx: Transaction, fence: RunFence): Promise<boolean> {
    const result = await tx.execute({
      sql: `SELECT generation, ownerId FROM ${TABLE_MEMORY_RUN_FENCES} WHERE runId = ?`,
      args: [fence.runId],
    });
    const row = result.rows[0];
    const generation = row ? Number(row.generation) : undefined;
    const raises = generation === undefined || generation < fence.generation;
    const reaffirms = generation === fence.generation && String(row!.ownerId) === fence.ownerId;
    if (!raises && !reaffirms) return false;
    // Every write un-retires the fence.
    await tx.execute({
      sql: `INSERT INTO ${TABLE_MEMORY_RUN_FENCES} (runId, generation, ownerId) VALUES (?, ?, ?)
        ON CONFLICT(runId) DO UPDATE SET generation = excluded.generation, ownerId = excluded.ownerId, retiredAt = NULL`,
      args: [fence.runId, fence.generation, fence.ownerId],
    });
    return true;
  }

  override async retireRunFence(fence: RunFence): Promise<boolean> {
    try {
      const retired = await this.#db.executeWriteOperationWithRetry(
        () =>
          withClientWriteLock(this.#client, () =>
            this.#client.execute({
              sql: `UPDATE ${TABLE_MEMORY_RUN_FENCES} SET retiredAt = ${DB_NOW_MS}
                WHERE runId = ? AND generation = ? AND ownerId = ?`,
              args: [fence.runId, fence.generation, fence.ownerId],
            }),
          ),
        'retireRunFence',
      );
      return retired.rowsAffected > 0;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'RETIRE_RUN_FENCE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runId: fence.runId },
        },
        error,
      );
    }
  }

  /** The check a write must pass: its own fence, otherwise the one in scope. */
  #runFenceCheck(fence: RunFence | undefined, operation: string): RunFenceCheck | undefined {
    const resolved = resolveRunFence(this, fence);
    return resolved && { claimsTable: TABLE_MEMORY_RUN_FENCES, fence: resolved, operation };
  }

  /**
   * Delete rows older than each policy's `maxAge`, batched and cancellable.
   *
   * Deletes children before parents (messages/resources before threads) so a
   * `threads` policy doesn't strand rows behind a deleted parent — there are no
   * FKs in the LibSQL schema, so cascade ordering is explicit here.
   */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const targets = resolveTargets({
      policies,
      descriptor: MemoryLibSQL.retentionTables,
      order: ['messages', 'resources', 'threads', 'runFences'],
    });
    return runPrune({ db: this.#db, domain: 'memory', targets, options, logger: this.logger });
  }

  private parseRow(row: any): MastraDBMessage {
    let content = row.content;
    try {
      content = JSON.parse(row.content);
    } catch {
      // use content as is if it's not JSON
    }
    const result = {
      id: row.id,
      content,
      role: row.role,
      createdAt: new Date(row.createdAt as string),
      threadId: row.thread_id,
      resourceId: row.resourceId,
    } as MastraDBMessage;
    if (row.type && row.type !== `v2`) result.type = row.type;
    return result;
  }

  private _sortMessages(messages: MastraDBMessage[], field: string, direction: string): MastraDBMessage[] {
    return messages.sort((a, b) => {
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

    const exactIds = new Set<string>();
    const windowed: NonNullable<StorageListMessagesInput['include']> = [];
    for (const inc of include) {
      if (!inc.id) continue;
      if ((inc.withPreviousMessages ?? 0) > 0 || (inc.withNextMessages ?? 0) > 0) windowed.push(inc);
      else exactIds.add(inc.id);
    }
    if (exactIds.size === 0 && windowed.length === 0) return null;

    const columns = `id, content, role, type, "createdAt", thread_id, "resourceId"`;
    const resourceCondition = resourceId ? ` AND "resourceId" = ?` : '';
    // Ids are bound as one JSON array so the statement stays under SQLite's bound-parameter cap
    // however many ids a caller passes.
    const idsInJson = `id IN (SELECT value FROM json_each(?))`;
    const rows: any[] = [];

    // Includes without context are plain primary-key reads: no cursor window, no UNION.
    // Found by message id, so without a resource a queued row named here is returned as stored.
    if (exactIds.size > 0) {
      const result = await this.#client.execute({
        sql: `SELECT ${columns} FROM "${TABLE_MESSAGES}" WHERE ${idsInJson}${resourceCondition}`,
        args: resourceId ? [JSON.stringify([...exactIds]), resourceId] : [JSON.stringify([...exactIds])],
      });
      rows.push(...(result.rows ?? []));
    }

    if (windowed.length > 0) {
      // Phase 1: Batch-fetch metadata for all windowed targets in a single query.
      const targetResult = await this.#client.execute({
        sql: `SELECT id, thread_id, "createdAt" FROM "${TABLE_MESSAGES}" WHERE ${idsInJson}${resourceCondition}`,
        args: resourceId
          ? [JSON.stringify(windowed.map(inc => inc.id)), resourceId]
          : [JSON.stringify(windowed.map(inc => inc.id))],
      });
      const targetMap = new Map(
        (targetResult.rows ?? []).map((r: any) => [
          r.id as string,
          { threadId: r.thread_id as string, createdAt: r.createdAt },
        ]),
      );

      // Phase 2: Cursor-based subqueries using materialized constants from Phase 1.
      // Uses "createdAt" directly so the (thread_id, createdAt) index covers the query.
      // Wrapped in SELECT * FROM (...) because SQLite does not allow ORDER BY inside
      // compound-select members (UNION ALL) directly.
      const branches: { sql: string; args: any[] }[] = [];
      for (const { id, withPreviousMessages = 0, withNextMessages = 0 } of windowed) {
        const target = targetMap.get(id);
        if (!target) continue;

        // The target message itself plus previous messages.
        branches.push({
          sql: `SELECT * FROM (
            SELECT ${columns} FROM "${TABLE_MESSAGES}"
            WHERE thread_id = ? AND "createdAt" <= ?${resourceCondition}
            ORDER BY "createdAt" DESC, id DESC
            LIMIT ?
          )`,
          args: [target.threadId, target.createdAt, ...(resourceId ? [resourceId] : []), withPreviousMessages + 1],
        });

        if (withNextMessages > 0) {
          branches.push({
            sql: `SELECT * FROM (
              SELECT ${columns} FROM "${TABLE_MESSAGES}"
              WHERE thread_id = ? AND "createdAt" > ?${resourceCondition}
              ORDER BY "createdAt" ASC, id ASC
              LIMIT ?
            )`,
            args: [target.threadId, target.createdAt, ...(resourceId ? [resourceId] : []), withNextMessages],
          });
        }
      }

      // SQLite rejects a compound SELECT with more than 500 terms, so run the branches in batches.
      for (let i = 0; i < branches.length; i += INCLUDE_UNION_BATCH_SIZE) {
        const batch = branches.slice(i, i + INCLUDE_UNION_BATCH_SIZE);
        const result = await this.#client.execute({
          sql: batch.map(b => b.sql).join(' UNION ALL '),
          args: batch.flatMap(b => b.args),
        });
        rows.push(...(result.rows ?? []));
      }
    }

    if (rows.length === 0) return null;

    const seen = new Set<string>();
    return rows
      .map(row => this.parseRow(row))
      .filter(message => {
        if (seen.has(message.id)) return false;
        seen.add(message.id);
        return true;
      })
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  public async listMessagesById({ messageIds }: { messageIds: string[] }): Promise<{ messages: MastraDBMessage[] }> {
    if (messageIds.length === 0) return { messages: [] };

    // Queued rows come back too, with their reserved `threadId`; no read by id filters them.
    try {
      const sql = `
        SELECT 
          id, 
          content, 
          role, 
          type,
          "createdAt", 
          thread_id,
          "resourceId"
        FROM "${TABLE_MESSAGES}"
        WHERE id IN (${messageIds.map(() => '?').join(', ')})
        ORDER BY "createdAt" DESC
      `;
      const result = await this.#client.execute({ sql, args: messageIds });
      if (!result.rows) return { messages: [] };

      const list = new MessageList().add(result.rows.map(this.parseRow), 'memory');
      return { messages: list.get.all.db() };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'LIST_MESSAGES_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { messageIds: JSON.stringify(messageIds) },
        },
        error,
      );
    }
  }

  public async listMessages(args: StorageListMessagesInput): Promise<StorageListMessagesOutput> {
    const { threadId, resourceId, include, filter, perPage: perPageInput, page = 0, orderBy } = args;

    // Normalize threadId to array
    const threadIds = Array.isArray(threadId) ? threadId : [threadId];

    if (threadIds.length === 0 || threadIds.some(id => !id.trim())) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'LIST_MESSAGES', 'INVALID_THREAD_ID'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: Array.isArray(threadId) ? threadId.join(',') : threadId },
        },
        new Error('threadId must be a non-empty string or array of non-empty strings'),
      );
    }
    for (const id of threadIds) assertNotQueueThreadId(id, 'listMessages');

    if (page < 0) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'LIST_MESSAGES', 'INVALID_PAGE'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { page },
        },
        new Error('page must be >= 0'),
      );
    }

    const perPage = normalizePerPage(perPageInput, 40);
    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);
    const metadataFilter = validateStorageMetadataFilter(filter?.metadata);

    try {
      // Determine sort field and direction
      const { field, direction } = this.parseOrderBy(orderBy, 'ASC');
      const orderByStatement = `ORDER BY "${field}" ${direction}`;

      // Build WHERE conditions - use IN for multiple thread IDs
      const threadPlaceholders = threadIds.map(() => '?').join(', ');
      const conditions: string[] = [`thread_id IN (${threadPlaceholders})`];
      const queryParams: InValue[] = [...threadIds];

      if (resourceId) {
        conditions.push(`"resourceId" = ?`);
        queryParams.push(resourceId);
      }

      if (filter?.dateRange?.start) {
        const startOp = filter.dateRange.startExclusive ? '>' : '>=';
        conditions.push(`"createdAt" ${startOp} ?`);
        queryParams.push(
          filter.dateRange.start instanceof Date ? filter.dateRange.start.toISOString() : filter.dateRange.start,
        );
      }

      if (filter?.dateRange?.end) {
        const endOp = filter.dateRange.endExclusive ? '<' : '<=';
        conditions.push(`"createdAt" ${endOp} ?`);
        queryParams.push(
          filter.dateRange.end instanceof Date ? filter.dateRange.end.toISOString() : filter.dateRange.end,
        );
      }

      addSqliteMetadataFilter(conditions, queryParams, metadataFilter);

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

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
        const list = new MessageList().add(includeMessages, 'memory');
        return {
          messages: this._sortMessages(list.get.all.db(), field, direction),
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      // Get total count
      const countResult = await this.#client.execute({
        sql: `SELECT COUNT(*) as count FROM ${TABLE_MESSAGES} ${whereClause}`,
        args: queryParams,
      });
      const countedTotal = Number(countResult.rows?.[0]?.count ?? 0);

      // Step 1: Get paginated messages from the thread first (without excluding included ones)
      // Not limited by `total`: a save can move a pending signal into the thread between the count and this read.
      const limitValue = perPageInput === false ? -1 : perPage;
      const dataResult = await this.#client.execute({
        sql: `SELECT id, content, role, type, "createdAt", "resourceId", "thread_id" FROM ${TABLE_MESSAGES} ${whereClause} ${orderByStatement} LIMIT ? OFFSET ?`,
        args: [...queryParams, limitValue, offset],
      });
      const messages: MastraDBMessage[] = (dataResult.rows || []).map((row: any) => this.parseRow(row));
      const paginatedCount = messages.length;
      // An unpaged read returns the rows saved after the count, so its total counts them too.
      const total = perPageInput === false ? Math.max(countedTotal, offset + paginatedCount) : countedTotal;

      // Only return early if there are no messages AND no includes to process
      if (total === 0 && messages.length === 0 && (!include || include.length === 0)) {
        return {
          messages: [],
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      // Step 2: Add included messages with context (if any), excluding duplicates
      const messageIds = new Set(messages.map(m => m.id));
      if (include && include.length > 0) {
        const includeMessages = await this._getIncludedMessages({ include, resourceId });
        if (includeMessages) {
          // Deduplicate: only add messages that aren't already in the paginated results
          for (const includeMsg of includeMessages) {
            if (!messageIds.has(includeMsg.id)) {
              messages.push(includeMsg);
              messageIds.add(includeMsg.id);
            }
          }
        }
      }

      // Use MessageList for proper deduplication and format conversion to V2
      const list = new MessageList().add(messages, 'memory');
      const finalMessages = this._sortMessages(list.get.all.db(), field, direction);

      // Calculate hasMore based on pagination window
      // If all thread messages have been returned (through pagination or include), hasMore = false
      // Otherwise, check if there are more pages in the pagination window
      const threadIdSet = new Set(threadIds);
      const returnedThreadMessageIds = new Set(
        finalMessages.filter(m => m.threadId && threadIdSet.has(m.threadId)).map(m => m.id),
      );
      const allThreadMessagesReturned = returnedThreadMessageIds.size >= total;
      const hasMore = metadataFilter
        ? perPageInput !== false && offset + paginatedCount < total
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
          id: createStorageErrorId('LIBSQL', 'LIST_MESSAGES', 'FAILED'),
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
      this.logger?.trackException?.(mastraError);
      throw mastraError;
    }
  }

  public async listMessagesByResourceId(
    args: StorageListMessagesByResourceIdInput,
  ): Promise<StorageListMessagesOutput> {
    const { resourceId, include, filter, perPage: perPageInput, page = 0, orderBy } = args;

    if (!resourceId || typeof resourceId !== 'string' || resourceId.trim().length === 0) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'LIST_MESSAGES_BY_RESOURCE_ID', 'INVALID_QUERY'),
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
          id: createStorageErrorId('LIBSQL', 'LIST_MESSAGES_BY_RESOURCE_ID', 'INVALID_PAGE'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { page },
        },
        new Error('page must be >= 0'),
      );
    }

    const perPage = normalizePerPage(perPageInput, 40);
    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);
    const metadataFilter = validateStorageMetadataFilter(filter?.metadata);

    try {
      // Determine sort field and direction
      const { field, direction } = this.parseOrderBy(orderBy, 'ASC');
      const orderByStatement = `ORDER BY "${field}" ${direction}`;

      // Build WHERE conditions
      const conditions: string[] = [];
      const queryParams: InValue[] = [];

      // Add resourceId filter (required for listMessagesByResourceId)
      conditions.push(`"resourceId" = ?`);
      queryParams.push(resourceId);

      if (filter?.dateRange?.start) {
        const startOp = filter.dateRange.startExclusive ? '>' : '>=';
        conditions.push(`"createdAt" ${startOp} ?`);
        queryParams.push(
          filter.dateRange.start instanceof Date ? filter.dateRange.start.toISOString() : filter.dateRange.start,
        );
      }

      if (filter?.dateRange?.end) {
        const endOp = filter.dateRange.endExclusive ? '<' : '<=';
        conditions.push(`"createdAt" ${endOp} ?`);
        queryParams.push(
          filter.dateRange.end instanceof Date ? filter.dateRange.end.toISOString() : filter.dateRange.end,
        );
      }

      addSqliteMetadataFilter(conditions, queryParams, metadataFilter);

      const whereClause = `WHERE ${conditions.join(' AND ')}`;

      // When perPage is 0 with no includes, there's nothing to return.
      if (perPage === 0 && (!include || include.length === 0)) {
        return { messages: [], total: 0, page, perPage: perPageForResponse, hasMore: false };
      }

      // Fast path: when perPage is 0 and include is provided, skip COUNT and data queries.
      if (perPage === 0 && include && include.length > 0) {
        const includeMessages = await this._getIncludedMessages({ include, resourceId });
        if (!includeMessages || includeMessages.length === 0) {
          return { messages: [], total: 0, page, perPage: perPageForResponse, hasMore: false };
        }
        const list = new MessageList().add(includeMessages, 'memory');
        return {
          messages: this._sortMessages(list.get.all.db(), field, direction),
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      // Get total count
      const countResult = await this.#client.execute({
        sql: `SELECT COUNT(*) as count FROM ${TABLE_MESSAGES} ${whereClause}`,
        args: queryParams,
      });
      const countedTotal = Number(countResult.rows?.[0]?.count ?? 0);

      // Step 1: Get paginated messages
      // Not limited by `total`: a save can move a pending signal into the resource between the count and this read.
      const limitValue = perPageInput === false ? -1 : perPage;
      const dataResult = await this.#client.execute({
        sql: `SELECT id, content, role, type, "createdAt", "resourceId", "thread_id" FROM ${TABLE_MESSAGES} ${whereClause} ${orderByStatement} LIMIT ? OFFSET ?`,
        args: [...queryParams, limitValue, offset],
      });
      const messages: MastraDBMessage[] = (dataResult.rows || []).map((row: any) => this.parseRow(row));
      // An unpaged read returns the rows saved after the count, so its total counts them too.
      const total = perPageInput === false ? Math.max(countedTotal, offset + messages.length) : countedTotal;

      // Only return early if there are no messages AND no includes to process
      if (total === 0 && messages.length === 0 && (!include || include.length === 0)) {
        return {
          messages: [],
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      // Step 2: Add included messages with context (if any), excluding duplicates
      const messageIds = new Set(messages.map(m => m.id));
      if (include && include.length > 0) {
        const includeMessages = await this._getIncludedMessages({ include, resourceId });
        if (includeMessages) {
          // Deduplicate: only add messages that aren't already in the paginated results
          for (const includeMsg of includeMessages) {
            if (!messageIds.has(includeMsg.id)) {
              messages.push(includeMsg);
              messageIds.add(includeMsg.id);
            }
          }
        }
      }

      // Use MessageList for proper deduplication and format conversion to V2
      const list = new MessageList().add(messages, 'memory');
      const finalMessages = this._sortMessages(list.get.all.db(), field, direction);

      // Calculate hasMore based on pagination window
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
          id: createStorageErrorId('LIBSQL', 'LIST_MESSAGES_BY_RESOURCE_ID', 'FAILED'),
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

  async saveMessages({
    messages,
    fence,
  }: {
    messages: MastraDBMessage[];
    fence?: RunFence;
  }): Promise<{ messages: MastraDBMessage[] }> {
    if (messages.length === 0) return { messages };
    for (const message of messages) assertNotQueueThreadId(message.threadId, 'saveMessages');

    try {
      const threadId = messages[0]?.threadId;
      if (!threadId) {
        throw new Error('Thread ID is required');
      }

      // Prepare batch statements for all messages
      const batchStatements = messages.map(message => {
        const time = message.createdAt || new Date();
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
        // A queued signal saved under its own thread becomes a message that takes the saved
        // createdAt; any other existing row keeps its createdAt.
        return {
          sql: `INSERT INTO "${TABLE_MESSAGES}" (id, thread_id, content, role, type, "createdAt", "resourceId") 
                  VALUES (?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(id) DO UPDATE SET
                    thread_id=excluded.thread_id,
                    content=excluded.content,
                    role=excluded.role,
                    type=excluded.type,
                    "resourceId"=excluded."resourceId",
                    "createdAt"=CASE WHEN thread_id IN (?, ?, ?) THEN excluded."createdAt" ELSE "createdAt" END
                `,
          args: [
            message.id,
            message.threadId!,
            typeof message.content === 'object' ? JSON.stringify(message.content) : message.content,
            message.role,
            message.type || 'v2',
            time instanceof Date ? time.toISOString() : time,
            message.resourceId,
            pendingQueueThreadId(message.threadId),
            takenQueueThreadId(message.threadId),
            queuedQueueThreadId(message.threadId),
          ],
        };
      });

      const now = new Date().toISOString();
      batchStatements.push({
        sql: `UPDATE "${TABLE_THREADS}" SET "updatedAt" = ? WHERE id = ?`,
        args: [now, threadId],
      });

      // Execute in batches to avoid potential limitations
      const BATCH_SIZE = 50; // Safe batch size for libsql

      // Separate message statements from thread update
      const messageStatements = batchStatements.slice(0, -1);
      const threadUpdateStatement = batchStatements[batchStatements.length - 1];

      // Every statement is an upsert or a timestamp bump, so a retry can rerun them all.
      await this.#fencedWrite('saveMessages', this.#runFenceCheck(fence, 'saveMessages'), async writer => {
        // Process message statements in batches
        for (let i = 0; i < messageStatements.length; i += BATCH_SIZE) {
          const batch = messageStatements.slice(i, i + BATCH_SIZE);
          if (batch.length > 0) {
            await writer.batch(batch);
          }
        }

        // Execute thread update separately
        if (threadUpdateStatement) {
          await writer.execute(threadUpdateStatement);
        }
      });

      const list = new MessageList().add(messages as any, 'memory');
      return { messages: list.get.all.db() };
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'SAVE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  async updateMessages({
    messages,
    fence,
  }: {
    messages: (Partial<Omit<MastraDBMessage, 'createdAt'>> & {
      id: string;
      content?: { metadata?: MastraMessageContentV2['metadata']; content?: MastraMessageContentV2['content'] };
    })[];
    fence?: RunFence;
  }): Promise<MastraDBMessage[]> {
    if (messages.length === 0) {
      return [];
    }
    for (const message of messages) assertNotQueueThreadId(message.threadId, 'updateMessages');

    // Read, merge and write under one write lock, so the merge can't be
    // based on rows another write changes in between.
    return this.#fencedWrite('updateMessages', this.#runFenceCheck(fence, 'updateMessages'), writer =>
      this.#updateMessages(writer, messages),
    );
  }

  async #updateMessages(
    writer: SqliteWriter,
    messages: (Partial<Omit<MastraDBMessage, 'createdAt'>> & {
      id: string;
      content?: { metadata?: MastraMessageContentV2['metadata']; content?: MastraMessageContentV2['content'] };
    })[],
  ): Promise<MastraDBMessage[]> {
    const messageIds = messages.map(m => m.id);
    const placeholders = messageIds.map(() => '?').join(',');

    // A queued signal is not a message yet, so it counts as missing.
    const selectSql = `SELECT * FROM ${TABLE_MESSAGES} WHERE id IN (${placeholders})`;
    const existingResult = await writer.execute({ sql: selectSql, args: messageIds });
    const existingMessages: MastraDBMessage[] = existingResult.rows
      .map(row => this.parseRow(row))
      .filter(message => !isQueueThreadId(message.threadId));

    if (existingMessages.length === 0) {
      return [];
    }

    const batchStatements: { sql: string; args: InValue[] }[] = [];
    const threadIdsToUpdate = new Set<string>();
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

      const setClauses = [];
      const args: InValue[] = [];
      const updatableFields = { ...fieldsToUpdate };

      // Special handling for the 'content' field to merge instead of overwrite
      if (updatableFields.content) {
        const newContent = {
          ...existingMessage.content,
          ...updatableFields.content,
          // Deep merge metadata if it exists on both
          ...(existingMessage.content?.metadata && updatableFields.content.metadata
            ? {
                metadata: {
                  ...existingMessage.content.metadata,
                  ...updatableFields.content.metadata,
                },
              }
            : {}),
        };
        setClauses.push(`${parseSqlIdentifier('content', 'column name')} = ?`);
        args.push(JSON.stringify(newContent));
        delete updatableFields.content;
      }

      for (const key in updatableFields) {
        if (Object.prototype.hasOwnProperty.call(updatableFields, key)) {
          const dbKey = columnMapping[key] || key;
          setClauses.push(`${parseSqlIdentifier(dbKey, 'column name')} = ?`);
          let value = updatableFields[key as keyof typeof updatableFields];

          if (typeof value === 'object' && value !== null) {
            value = JSON.stringify(value);
          }
          args.push(value as InValue);
        }
      }

      if (setClauses.length === 0) continue;

      args.push(id);

      const sql = `UPDATE ${TABLE_MESSAGES} SET ${setClauses.join(', ')} WHERE id = ?`;
      batchStatements.push({ sql, args });
    }

    if (batchStatements.length === 0) {
      return existingMessages;
    }

    const now = new Date().toISOString();
    for (const threadId of threadIdsToUpdate) {
      if (threadId) {
        batchStatements.push({
          sql: `UPDATE ${TABLE_THREADS} SET updatedAt = ? WHERE id = ?`,
          args: [now, threadId],
        });
      }
    }

    await writer.batch(batchStatements);

    const updatedResult = await writer.execute({ sql: selectSql, args: messageIds });
    return updatedResult.rows.map(row => this.parseRow(row)).filter(message => !isQueueThreadId(message.threadId));
  }

  async deleteMessages(messageIds: string[], options?: { fence?: RunFence }): Promise<void> {
    if (!messageIds || messageIds.length === 0) {
      return;
    }

    try {
      // Process in batches to avoid SQL parameter limits
      const BATCH_SIZE = 100;

      const check = this.#runFenceCheck(options?.fence, 'deleteMessages');
      // Use a transaction to ensure consistency; a retry reruns it from the start.
      await this.#db.executeWriteOperationWithRetry(
        () =>
          inWriteTransaction(this.#client, async tx => {
            if (check) await assertRunFence(tx, check);
            // Per attempt, so a retry doesn't touch threads collected by a rolled-back attempt.
            const threadIds = new Set<string>();
            for (let i = 0; i < messageIds.length; i += BATCH_SIZE) {
              const batch = messageIds.slice(i, i + BATCH_SIZE);
              const placeholders = batch.map(() => '?').join(',');

              // A queued signal is not a message; `cancelPendingSignals` removes a pending one.
              // This read decides which ids are queued, and the delete in the same write transaction
              // goes by id, so it removes exactly the rows the read kept; no SQL here tests the prefix.
              const result = await tx.execute({
                sql: `SELECT id, thread_id FROM "${TABLE_MESSAGES}" WHERE id IN (${placeholders})`,
                args: batch,
              });
              const kept = (result.rows ?? []).filter(row => !isQueueThreadId(row.thread_id as string | null));
              if (kept.length === 0) continue;

              for (const row of kept) {
                if (row.thread_id) threadIds.add(row.thread_id as string);
              }

              // Delete messages in this batch
              await tx.execute({
                sql: `DELETE FROM "${TABLE_MESSAGES}" WHERE id IN (${kept.map(() => '?').join(',')})`,
                args: kept.map(row => row.id as string),
              });
            }

            // Update thread timestamps within the transaction
            if (threadIds.size > 0) {
              const now = new Date().toISOString();
              for (const threadId of threadIds) {
                await tx.execute({
                  sql: `UPDATE "${TABLE_THREADS}" SET "updatedAt" = ? WHERE id = ?`,
                  args: [now, threadId],
                });
              }
            }
          }),
        'deleteMessages',
      );

      // TODO: Delete from vector store if semantic recall is enabled
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'DELETE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { messageIds: messageIds.join(', ') },
        },
        error,
      );
    }
  }

  async getResourceById({ resourceId }: { resourceId: string }): Promise<StorageResourceType | null> {
    const result = await this.#db.select<StorageResourceType>({
      tableName: TABLE_RESOURCES,
      keys: { id: resourceId },
    });

    if (!result) {
      return null;
    }

    return {
      ...result,
      // Ensure workingMemory is always returned as a string, even if auto-parsed as JSON
      workingMemory:
        result.workingMemory && typeof result.workingMemory === 'object'
          ? JSON.stringify(result.workingMemory)
          : result.workingMemory,
      metadata: typeof result.metadata === 'string' ? JSON.parse(result.metadata) : result.metadata,
      createdAt: new Date(result.createdAt),
      updatedAt: new Date(result.updatedAt),
    };
  }

  async saveResource({ resource }: { resource: StorageResourceType }): Promise<StorageResourceType> {
    return this.#insertResource(resource, undefined);
  }

  async #insertResource(resource: StorageResourceType, check: RunFenceCheck | undefined): Promise<StorageResourceType> {
    await this.#db.insert({
      tableName: TABLE_RESOURCES,
      record: {
        ...resource,
        // metadata is handled by prepareStatement which stringifies jsonb columns
      },
      check,
    });

    return resource;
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
    const check = this.#runFenceCheck(fence, 'updateResource');
    const existingResource = await this.getResourceById({ resourceId });

    if (!existingResource) {
      // Create new resource if it doesn't exist
      const newResource: StorageResourceType = {
        id: resourceId,
        workingMemory,
        metadata: metadata || {},
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      return this.#insertResource(newResource, check);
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

    const updates: string[] = [];
    const values: InValue[] = [];

    if (workingMemory !== undefined) {
      updates.push('workingMemory = ?');
      values.push(workingMemory);
    }

    if (metadata) {
      updates.push('metadata = jsonb(?)');
      values.push(JSON.stringify(updatedResource.metadata));
    }

    updates.push('updatedAt = ?');
    values.push(updatedResource.updatedAt.toISOString());

    values.push(resourceId);

    await this.#fencedWrite('updateResource', check, writer =>
      writer.execute({
        sql: `UPDATE ${TABLE_RESOURCES} SET ${updates.join(', ')} WHERE id = ?`,
        args: values,
      }),
    );

    return updatedResource;
  }

  async getThreadById({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId?: string;
  }): Promise<StorageThreadType | null> {
    try {
      const keys: Record<string, any> = { id: threadId };
      if (resourceId !== undefined) {
        keys.resourceId = resourceId;
      }

      const result = await this.#db.select<
        Omit<StorageThreadType, 'createdAt' | 'updatedAt'> & { createdAt: string; updatedAt: string }
      >({
        tableName: TABLE_THREADS,
        keys,
      });

      if (!result) {
        return null;
      }

      return {
        ...result,
        metadata: typeof result.metadata === 'string' ? JSON.parse(result.metadata) : result.metadata,
        createdAt: new Date(result.createdAt),
        updatedAt: new Date(result.updatedAt),
      };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'GET_THREAD_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId },
        },
        error,
      );
    }
  }

  /**
   * Atomically reassign a thread and all of its messages to a different resource.
   *
   * Runs inside a single write transaction. SQLite serializes write transactions, so overlapping
   * transfers of the same thread cannot interleave the thread update with the message update:
   * either both the thread and every message move to the new resource, or neither does. The
   * thread's `createdAt` is preserved. Callers are responsible for authorizing the reassignment.
   */
  async updateThreadResourceId({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId: string;
  }): Promise<StorageThreadType> {
    try {
      return await this.#write('updateThreadResourceId', async () => {
        const tx = await this.#client.transaction('write');
        try {
          const result = await tx.execute({
            sql: `SELECT * FROM "${TABLE_THREADS}" WHERE id = ?`,
            args: [threadId],
          });
          const row = result.rows?.[0] as
            | (Omit<StorageThreadType, 'createdAt' | 'updatedAt'> & { createdAt: string; updatedAt: string })
            | undefined;

          if (!row) {
            throw new Error(`Thread "${threadId}" not found`);
          }

          const currentResourceId = row.resourceId as string;
          const normalized: StorageThreadType = {
            id: row.id as string,
            resourceId: currentResourceId,
            title: row.title as string,
            metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata as any),
            createdAt: new Date(row.createdAt),
            updatedAt: new Date(row.updatedAt),
          };

          if (currentResourceId === resourceId) {
            await tx.commit();
            return normalized;
          }

          const now = new Date();
          await tx.execute({
            sql: `UPDATE "${TABLE_THREADS}" SET "resourceId" = ?, "updatedAt" = ? WHERE id = ?`,
            args: [resourceId, now.toISOString(), threadId],
          });
          await tx.execute({
            sql: `UPDATE "${TABLE_MESSAGES}" SET "resourceId" = ? WHERE thread_id = ?`,
            args: [resourceId, threadId],
          });

          await tx.commit();
          return { ...normalized, resourceId, updatedAt: now };
        } catch (error) {
          await tx.rollback();
          throw error;
        }
      });
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'UPDATE_THREAD_RESOURCE_ID', 'FAILED'),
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
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'LIST_THREADS', 'INVALID_PAGE'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { page, ...(perPageInput !== undefined && { perPage: perPageInput }) },
        },
        error instanceof Error ? error : new Error('Invalid pagination parameters'),
      );
    }

    const perPage = normalizePerPage(perPageInput, 100);

    // Validate metadata keys to prevent SQL injection
    try {
      this.validateMetadataKeys(filter?.metadata);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'LIST_THREADS', 'INVALID_METADATA_KEY'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { metadataKeys: filter?.metadata ? Object.keys(filter.metadata).join(', ') : '' },
        },
        error instanceof Error ? error : new Error('Invalid metadata key'),
      );
    }

    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);
    const { field, direction } = this.parseOrderBy(orderBy);

    try {
      const whereClauses: string[] = [];
      const queryParams: InValue[] = [];

      // Add resourceId filter if provided
      if (filter?.resourceId) {
        whereClauses.push('resourceId = ?');
        queryParams.push(filter.resourceId);
      }

      // Add metadata filters if provided (AND logic)
      // Keys are validated above to prevent SQL injection
      if (filter?.metadata && Object.keys(filter.metadata).length > 0) {
        for (const [key, value] of Object.entries(filter.metadata)) {
          // Handle null values specially: json_extract returns SQL NULL for JSON null,
          // and NULL = NULL evaluates to NULL (not true) in SQL
          if (value === null) {
            whereClauses.push(`json_extract(metadata, '$.${key}') IS NULL`);
          } else if (typeof value === 'boolean') {
            // json_extract returns 1 for true, 0 for false (integers, not strings)
            whereClauses.push(`json_extract(metadata, '$.${key}') = ?`);
            queryParams.push(value ? 1 : 0);
          } else if (typeof value === 'number') {
            // Numbers are returned as-is by json_extract
            whereClauses.push(`json_extract(metadata, '$.${key}') = ?`);
            queryParams.push(value);
          } else if (typeof value === 'string') {
            // Strings are returned unquoted by json_extract
            whereClauses.push(`json_extract(metadata, '$.${key}') = ?`);
            queryParams.push(value);
          } else {
            // Objects and arrays are not supported for filtering
            throw new MastraError({
              id: createStorageErrorId('LIBSQL', 'LIST_THREADS', 'INVALID_METADATA_VALUE'),
              domain: ErrorDomain.STORAGE,
              category: ErrorCategory.USER,
              text: `Metadata filter value for key "${key}" must be a scalar type (string, number, boolean, or null), got ${typeof value}`,
              details: { key, valueType: typeof value },
            });
          }
        }
      }

      const whereClause = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
      const baseQuery = `FROM ${TABLE_THREADS} ${whereClause}`;

      const mapRowToStorageThreadType = (row: any): StorageThreadType => ({
        id: row.id as string,
        resourceId: row.resourceId as string,
        title: row.title as string,
        createdAt: new Date(row.createdAt as string),
        updatedAt: new Date(row.updatedAt as string),
        metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata,
      });

      const countResult = await this.#client.execute({
        sql: `SELECT COUNT(*) as count ${baseQuery}`,
        args: queryParams,
      });
      const total = Number(countResult.rows?.[0]?.count ?? 0);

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
      const dataResult = await this.#client.execute({
        sql: `SELECT ${buildSelectColumns(TABLE_THREADS)} ${baseQuery} ORDER BY "${field}" ${direction}, id ${direction} LIMIT ? OFFSET ?`,
        args: [...queryParams, limitValue, offset],
      });

      const threads = (dataResult.rows || []).map(mapRowToStorageThreadType);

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
          id: createStorageErrorId('LIBSQL', 'LIST_THREADS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            ...(filter?.resourceId && { resourceId: filter.resourceId }),
            hasMetadataFilter: !!filter?.metadata,
          },
        },
        error,
      );
      this.logger?.trackException?.(mastraError);
      this.logger?.error?.(mastraError.toString());
      throw mastraError;
    }
  }

  async saveThread({ thread, fence }: { thread: StorageThreadType; fence?: RunFence }): Promise<StorageThreadType> {
    assertNotQueueThreadId(thread.id, 'saveThread');
    try {
      // The thread's signal run is not part of the thread, so saving the thread keeps it.
      await this.#db.insertPreserving({
        tableName: TABLE_THREADS,
        record: {
          ...thread,
          // metadata is handled by prepareStatement which stringifies jsonb columns
        },
        preserve: Object.keys(SIGNAL_THREAD_COLUMNS),
        check: this.#runFenceCheck(fence, 'saveThread'),
      });

      return thread;
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      const mastraError = new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'SAVE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: thread.id },
        },
        error,
      );
      this.logger?.trackException?.(mastraError);
      this.logger?.error?.(mastraError.toString());
      throw mastraError;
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
    const check = this.#runFenceCheck(fence, 'updateThread');
    const notFoundId = createStorageErrorId('LIBSQL', 'UPDATE_THREAD', 'NOT_FOUND');
    const notFound = () =>
      new MastraError({
        id: notFoundId,
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: `Thread ${id} not found`,
        details: {
          status: 404,
          threadId: id,
        },
      });
    const updateFailed = (error: unknown) =>
      new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'UPDATE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Failed to update thread ${id}`,
          details: { threadId: id },
        },
        error,
      );

    const now = new Date();
    if (metadata === undefined) {
      // Leave the metadata column alone: rewriting it from an earlier read would
      // drop a metadata write that landed in between.
      let row: Record<string, unknown> | undefined;
      try {
        const result = await this.#fencedWrite('updateThread', check, writer =>
          writer.execute({
            sql: `UPDATE ${TABLE_THREADS} SET title = COALESCE(?, title), updatedAt = ? WHERE id = ?
                  RETURNING id, resourceId, title, json(metadata) AS metadata, createdAt`,
            args: [title ?? null, now.toISOString(), id],
          }),
        );
        row = result.rows[0];
      } catch (error) {
        if (isRunFenceConflictError(error)) throw error;
        throw updateFailed(error);
      }
      if (!row) throw notFound();
      return {
        id: row.id as string,
        resourceId: row.resourceId as string,
        title: row.title as string,
        // Base spread a NULL column into {}; keep returning an object.
        metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : ((row.metadata as any) ?? {}),
        createdAt: new Date(row.createdAt as string),
        updatedAt: now,
      };
    }

    try {
      // Read, merge and write in one write transaction. BEGIN IMMEDIATE holds the database write
      // lock from the read through the update, so a writer in this or another process cannot commit
      // in between and have its metadata keys dropped. A retry reruns the whole transaction.
      return await this.#db.executeWriteOperationWithRetry(
        () =>
          inWriteTransaction(this.#client, async tx => {
            if (check) await assertRunFence(tx, check);
            const thread = await this.#readThreadInTransaction(tx, id);
            if (!thread) throw notFound();

            const updatedThread: StorageThreadType = {
              ...thread,
              title: title ?? thread.title,
              metadata: { ...thread.metadata, ...metadata },
              updatedAt: now,
            };
            await tx.execute({
              // COALESCE so an omitted title leaves the stored one alone.
              sql: `UPDATE ${TABLE_THREADS} SET title = COALESCE(?, title), metadata = jsonb(?), updatedAt = ? WHERE id = ?`,
              args: [title ?? null, JSON.stringify(updatedThread.metadata), now.toISOString(), id],
            });
            return updatedThread;
          }),
        'updateThread',
      );
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      // Our own NOT_FOUND carries a 404 callers depend on; never re-wrap it.
      if (error instanceof MastraError && error.id === notFoundId) throw error;
      throw updateFailed(error);
    }
  }

  /**
   * Cross-process atomic metadata read-modify-write: the write transaction holds the database
   * write lock from the read through the write, so `update` sees every key a concurrent writer
   * already committed and none is dropped. A retry reruns the transaction, `update` included.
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
    const check = this.#runFenceCheck(fence, 'updateThreadMetadata');
    try {
      return await this.#db.executeWriteOperationWithRetry(
        () =>
          inWriteTransaction(this.#client, async tx => {
            const thread = await this.#readThreadInTransaction(tx, id, resourceId);
            if (!thread) return null;

            let patch: Record<string, unknown> | undefined;
            try {
              patch = update(thread);
            } catch (error) {
              throw new ThreadMetadataCallbackError(error);
            }
            if (!patch) return thread;

            // Only a write needs the fence; a missing thread or a no-op returns as before.
            if (check) await assertRunFence(tx, check);
            const now = new Date();
            const metadata = { ...thread.metadata, ...patch };
            await tx.execute({
              // A metadata-only write leaves the title alone.
              sql: `UPDATE ${TABLE_THREADS} SET metadata = jsonb(?), updatedAt = ? WHERE id = ?`,
              args: [JSON.stringify(metadata), now.toISOString(), id],
            });
            return { ...thread, metadata, updatedAt: now };
          }),
        'updateThreadMetadata',
      );
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      // `update` runs inside the transaction; whatever it throws reaches the caller unchanged, as
      // in the base implementation and pg, after the transaction rolled back.
      if (error instanceof ThreadMetadataCallbackError) throw error.cause;
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'UPDATE_THREAD_METADATA', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Failed to update metadata of thread ${id}`,
          details: { threadId: id },
        },
        error,
      );
    }
  }

  /** Reads a thread through `tx`, projecting `jsonb` metadata through `json(...)` like `getThreadById`. */
  async #readThreadInTransaction(tx: Transaction, id: string, resourceId?: string): Promise<StorageThreadType | null> {
    const result = await tx.execute({
      sql: `SELECT ${buildSelectColumns(TABLE_THREADS)} FROM "${TABLE_THREADS}" WHERE id = ?${resourceId !== undefined ? ' AND "resourceId" = ?' : ''}`,
      args: resourceId !== undefined ? [id, resourceId] : [id],
    });
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: row.id as string,
      resourceId: row.resourceId as string,
      title: row.title as string,
      metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata as any),
      createdAt: new Date(row.createdAt as string),
      updatedAt: new Date(row.updatedAt as string),
    };
  }

  async deleteThread({ threadId }: { threadId: string }): Promise<void> {
    // No thread has a reserved id; deleting by it would remove another thread's queued signals.
    if (isQueueThreadId(threadId)) return;
    try {
      // Delete messages and pending signals first (child records), then thread, in one write batch: a
      // single request and transaction, not an interactive one held across awaits. A run-scoped
      // pending signal checks the thread row in its own write transaction, so it cannot land between
      // the two deletes and be left behind for a deleted thread.
      await this.#write('deleteThread', () =>
        this.#client.batch(
          [
            {
              sql: `DELETE FROM ${TABLE_MESSAGES} WHERE thread_id IN (?, ?, ?, ?)`,
              args: [
                threadId,
                pendingQueueThreadId(threadId),
                takenQueueThreadId(threadId),
                queuedQueueThreadId(threadId),
              ],
            },
            { sql: `DELETE FROM ${TABLE_THREADS} WHERE id = ?`, args: [threadId] },
          ],
          'write',
        ),
      );
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'DELETE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId },
        },
        error,
      );
    }
  }

  async copyThread(args: StorageCloneThreadInput): Promise<StorageCopyThreadOutput> {
    const { sourceThreadId, newThreadId: providedThreadId, resourceId, title, metadata, options } = args;

    // Get the source thread
    const sourceThread = await this.getThreadById({ threadId: sourceThreadId });
    if (!sourceThread) {
      throw new MastraError({
        id: createStorageErrorId('LIBSQL', 'CLONE_THREAD', 'SOURCE_NOT_FOUND'),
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
    const existingThread = await this.getThreadById({ threadId: newThreadId });
    if (existingThread) {
      throw new MastraError({
        id: createStorageErrorId('LIBSQL', 'CLONE_THREAD', 'THREAD_EXISTS'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: `Thread with id ${newThreadId} already exists`,
        details: { newThreadId },
      });
    }

    try {
      // Build message query with filters. Only ids (and createdAt for ordering / clone
      // metadata) are read here — content is copied inside the database via
      // INSERT … SELECT and never returned to the JS heap.
      let messageQuery = `SELECT id, "createdAt"
                          FROM "${TABLE_MESSAGES}" WHERE thread_id = ?`;
      const messageParams: InValue[] = [sourceThreadId];

      // Apply date filters
      if (options?.messageFilter?.startDate) {
        messageQuery += ` AND "createdAt" >= ?`;
        messageParams.push(
          options.messageFilter.startDate instanceof Date
            ? options.messageFilter.startDate.toISOString()
            : options.messageFilter.startDate,
        );
      }
      if (options?.messageFilter?.endDate) {
        messageQuery += ` AND "createdAt" <= ?`;
        messageParams.push(
          options.messageFilter.endDate instanceof Date
            ? options.messageFilter.endDate.toISOString()
            : options.messageFilter.endDate,
        );
      }

      // Apply message ID filter
      if (options?.messageFilter?.messageIds && options.messageFilter.messageIds.length > 0) {
        messageQuery += ` AND id IN (${options.messageFilter.messageIds.map(() => '?').join(', ')})`;
        messageParams.push(...options.messageFilter.messageIds);
      }

      messageQuery += ` ORDER BY "createdAt" ASC`;

      // Apply message limit (from most recent, so we need to reverse order for limit then sort back)
      if (options?.messageLimit && options.messageLimit > 0) {
        const limitQuery = `SELECT * FROM (${messageQuery.replace('ORDER BY "createdAt" ASC', 'ORDER BY "createdAt" DESC')} LIMIT ?) ORDER BY "createdAt" ASC`;
        messageParams.push(options.messageLimit);
        messageQuery = limitQuery;
      }

      const sourceMessagesResult = await this.#client.execute({ sql: messageQuery, args: messageParams });
      const sourceMessages = sourceMessagesResult.rows || [];

      const now = new Date();
      const nowStr = now.toISOString();

      // Determine the last message ID for clone metadata
      const lastMessageId =
        sourceMessages.length > 0 ? (sourceMessages[sourceMessages.length - 1]!.id as string) : undefined;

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

      // Use transaction for consistency
      return await this.#write('copyThread', async () => {
        const tx = await this.#client.transaction('write');

        try {
          // Insert the new thread
          await tx.execute({
            sql: `INSERT INTO "${TABLE_THREADS}" (id, "resourceId", title, metadata, "createdAt", "updatedAt")
                  VALUES (?, ?, ?, jsonb(?), ?, ?)`,
            args: [
              newThread.id,
              newThread.resourceId,
              newThread.title ?? '',
              JSON.stringify(newThread.metadata),
              nowStr,
              nowStr,
            ],
          });

          // Copy messages under new IDs. content/role/type are read from the source row
          // within SQL and never materialized in the JS heap.
          const messageIdMap: Record<string, string> = {};
          const targetResourceId = resourceId || sourceThread.resourceId;

          for (const sourceMsg of sourceMessages) {
            const newMessageId = crypto.randomUUID();
            const sourceMsgId = sourceMsg.id as string;
            messageIdMap[sourceMsgId] = newMessageId;

            const insertResult = await tx.execute({
              sql: `INSERT INTO "${TABLE_MESSAGES}" (id, thread_id, content, role, type, "createdAt", "resourceId")
                    SELECT ?, ?, content, role, type, "createdAt", ?
                    FROM "${TABLE_MESSAGES}" WHERE id = ? AND thread_id = ?`,
              args: [newMessageId, newThreadId, targetResourceId, sourceMsgId, sourceThreadId],
            });
            if (insertResult.rowsAffected !== 1) {
              throw new Error(
                `Failed to copy message ${sourceMsgId}: expected 1 row copied but got ${insertResult.rowsAffected}`,
              );
            }
          }

          await tx.commit();

          return { thread: newThread, messageIdMap };
        } catch (error) {
          await tx.rollback();
          throw error;
        }
      });
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'CLONE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { sourceThreadId, newThreadId },
        },
        error,
      );
    }
  }

  // ============================================
  // Pending Agent Signals
  // A method that checks the thread's signal run and writes runs as one write batch: a single
  // transaction opened with BEGIN IMMEDIATE, so no other connection or process writes between
  // its check and its writes. The batch is one request, so no transaction stays open across
  // round trips. None of these methods touches the thread's updatedAt.
  // ============================================

  async setSignalRun({ threadId, runId }: { threadId: string; runId: string }): Promise<void> {
    assertNotQueueThreadId(threadId, 'setSignalRun');
    try {
      // Any change of the recorded run releases the queued rows, also from none: a store that
      // predates queued rows clears the run on close without releasing them. The move reads the
      // previous run before the second statement replaces it.
      await this.#write('setSignalRun', () =>
        this.#client.batch(
          [
            {
              sql: `UPDATE "${TABLE_MESSAGES}" SET thread_id = ?
                    WHERE thread_id = ? AND EXISTS (SELECT 1 FROM "${TABLE_THREADS}" WHERE id = ? AND "signalRunId" IS NOT ?)`,
              args: [pendingQueueThreadId(threadId), queuedQueueThreadId(threadId), threadId, runId],
            },
            { sql: `UPDATE "${TABLE_THREADS}" SET "signalRunId" = ? WHERE id = ?`, args: [runId, threadId] },
          ],
          'write',
        ),
      );
    } catch (error) {
      throw this.#pendingSignalError('SET_SIGNAL_RUN', error, { threadId, runId });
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
        id: createStorageErrorId('LIBSQL', 'TRY_ADMIT_SIGNAL_RUN', 'INVALID_PREDECESSOR'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: 'A run cannot be its own predecessor',
        details: { threadId, runId: fence.runId },
      });
    }
    const inputs = [...new Set(inputIds)];
    const pendingId = pendingQueueThreadId(threadId);
    const takenId = takenQueueThreadId(threadId);
    const queuedId = queuedQueueThreadId(threadId);
    try {
      // `BEGIN IMMEDIATE` holds the database's write lock from the first read, so no other connection
      // or process writes between the checks and the writes. A refusal throws to roll back the raise.
      // One statement at a time: the rollback of a refused one must not meet another still running.
      return await this.#db.executeWriteOperationWithRetry(
        () =>
          inWriteTransaction(this.#client, async tx => {
            await this.#assertUnretiredFence(tx, fence, 'tryAdmitSignalRun');
            const raised = !predecessor || (await this.#raiseFenceIn(tx, predecessor.fence));
            const threadResult = await tx.execute({
              sql: `SELECT "resourceId", "signalRunId" FROM "${TABLE_THREADS}" WHERE id = ?`,
              args: [threadId],
            });
            const thread = threadResult.rows[0];
            const notFound = () =>
              new MastraError({
                id: createStorageErrorId('LIBSQL', 'TRY_ADMIT_SIGNAL_RUN', 'THREAD_NOT_FOUND'),
                domain: ErrorDomain.STORAGE,
                category: ErrorCategory.USER,
                text: `Thread ${threadId} not found for resource ${resourceId}`,
                details: { threadId, resourceId },
              });
            if (!thread) throw notFound();
            const holder = typeof thread.signalRunId === 'string' ? thread.signalRunId : null;
            // Already the signal run (a retry of an admission that committed, or a resume of a run whose thread
            // has since moved to another resource): admitted with nothing checked or moved, so rows sent to it
            // meanwhile stay claimable.
            if (holder === fence.runId) throw new SignalRunAdmissionRollback(holder);
            if (thread.resourceId !== resourceId) throw notFound();
            if (predecessor) {
              if (!raised || holder !== predecessor.fence.runId) throw new SignalRunAdmissionRollback(holder);
              // The predecessor's close: its consumed rows go, its other taken rows go back to pending.
              await tx.execute({
                sql: `DELETE FROM "${TABLE_MESSAGES}" WHERE thread_id = ? AND id IN (SELECT value FROM json_each(?))`,
                args: [takenId, JSON.stringify(predecessor.consumedIds)],
              });
              await tx.execute({
                sql: `UPDATE "${TABLE_MESSAGES}" SET thread_id = ? WHERE thread_id = ?`,
                args: [pendingId, takenId],
              });
            } else if (holder !== null) {
              return { acquired: false as const, holder };
            }
            // Queued rows waited for a run that is gone, as with `setSignalRun`.
            await tx.execute({
              sql: `UPDATE "${TABLE_MESSAGES}" SET thread_id = ? WHERE thread_id = ?`,
              args: [pendingId, queuedId],
            });
            await tx.execute({
              sql: `UPDATE "${TABLE_THREADS}" SET "signalRunId" = ? WHERE id = ?`,
              args: [fence.runId, threadId],
            });
            // After the settlement, so what it returned to pending waits too.
            if (resume) {
              await tx.execute({
                sql: `UPDATE "${TABLE_MESSAGES}" SET thread_id = ? WHERE thread_id = ?`,
                args: [queuedId, pendingId],
              });
            }
            // Last, after the settlement, which may return an input to pending or delete it as consumed. A
            // missing input throws to roll back everything above.
            if (inputs.length) {
              const taken = await tx.execute({
                sql: `UPDATE "${TABLE_MESSAGES}" SET thread_id = ?
                      WHERE thread_id IN (?, ?) AND id IN (SELECT value FROM json_each(?))`,
                args: [takenId, pendingId, queuedId, JSON.stringify(inputs)],
              });
              if (taken.rowsAffected < inputs.length) throw new SignalRunAdmissionRollback(holder, true);
            }
            return { acquired: true as const };
          }).catch((error: unknown) => {
            // Answered here, once rolled back, so the write retry neither sees nor logs a refusal.
            if (!(error instanceof SignalRunAdmissionRollback)) throw error;
            if (error.holder === fence.runId) return { acquired: true as const };
            return {
              acquired: false as const,
              holder: error.holder,
              ...(error.inputGone && { inputGone: true as const }),
            };
          }),
        'tryAdmitSignalRun',
      );
    } catch (error) {
      if (error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw this.#pendingSignalError('TRY_ADMIT_SIGNAL_RUN', error, { threadId, runId: fence.runId });
    }
  }

  /** Rejects unless `fence` is the run's current memory fence and its execution has not settled. */
  async #assertUnretiredFence(tx: Transaction, fence: RunFence, operation: string): Promise<void> {
    const result = await tx.execute({
      sql: `SELECT generation, ownerId, retiredAt FROM ${TABLE_MEMORY_RUN_FENCES} WHERE runId = ?`,
      args: [fence.runId],
    });
    const row = result.rows[0];
    const current = row && { generation: Number(row.generation), ownerId: String(row.ownerId) };
    if (!row || row.retiredAt !== null || !matchesRunFence(current, fence)) {
      throw new RunFenceConflictError(fence, operation);
    }
  }

  async getSignalRun({ threadId }: { threadId: string }): Promise<string | null> {
    assertNotQueueThreadId(threadId, 'getSignalRun');
    try {
      const result = await this.#client.execute({
        sql: `SELECT "signalRunId" FROM "${TABLE_THREADS}" WHERE id = ?`,
        args: [threadId],
      });
      const runId = result.rows[0]?.signalRunId;
      return typeof runId === 'string' ? runId : null;
    } catch (error) {
      throw this.#pendingSignalError('GET_SIGNAL_RUN', error, { threadId });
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
  }): Promise<'accepted' | 'run-closed' | 'thread-not-found'> {
    if (!message.threadId) throw new Error('Thread ID is required');
    if (!message.resourceId) throw new Error('Resource ID is required');
    assertNotQueueThreadId(message.threadId, 'enqueuePendingSignal');

    const createdAt = message.createdAt || new Date();
    // The row has no resource until the save moves it to its thread.
    const pendingId = pendingQueueThreadId(message.threadId);
    // A run-scoped send only lands while that run is the signal run, so a queued one is always queued.
    const targetId = queued && toRunId !== undefined ? queuedQueueThreadId(message.threadId) : pendingId;
    const row: InValue[] = [
      message.id,
      targetId,
      typeof message.content === 'object' ? JSON.stringify(message.content) : message.content,
      message.role,
      message.type || 'v2',
      createdAt instanceof Date ? createdAt.toISOString() : createdAt,
    ];
    // An existing id, in any thread or state, writes nothing.
    const insert = `INSERT INTO "${TABLE_MESSAGES}" (id, thread_id, content, role, type, "createdAt")`;

    try {
      if (toRunId === undefined && queued) {
        // The thread's signal run is read in the insert's own statement, so a close lands before or after it.
        await this.#write('enqueuePendingSignal', () =>
          this.#client.execute({
            sql: `${insert} SELECT ?, CASE WHEN EXISTS (SELECT 1 FROM "${TABLE_THREADS}" WHERE id = ? AND "signalRunId" IS NOT NULL) THEN ? ELSE ? END, ?, ?, ?, ?
                  WHERE 1 ON CONFLICT(id) DO NOTHING`,
            args: [row[0]!, message.threadId!, queuedQueueThreadId(message.threadId!), pendingId, ...row.slice(2)],
          }),
        );
        return 'accepted';
      }
      if (toRunId === undefined) {
        await this.#write('enqueuePendingSignal', () =>
          this.#client.execute({
            sql: `${insert} VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
            args: row,
          }),
        );
        return 'accepted';
      }

      // The read reports why the insert's condition failed; both run in one transaction, so they agree.
      const [threadResult] = await this.#write('enqueuePendingSignal', () =>
        this.#client.batch(
          [
            {
              sql: `SELECT "resourceId", "signalRunId" FROM "${TABLE_THREADS}" WHERE id = ?`,
              args: [message.threadId!],
            },
            {
              sql: `${insert} SELECT ?, ?, ?, ?, ?, ?
                    WHERE EXISTS (SELECT 1 FROM "${TABLE_THREADS}" WHERE id = ? AND "resourceId" = ? AND "signalRunId" = ?)
                    ON CONFLICT(id) DO NOTHING`,
              args: [...row, message.threadId!, message.resourceId!, toRunId],
            },
          ],
          'write',
        ),
      );
      const thread = threadResult!.rows[0];
      if (!thread || thread.resourceId !== message.resourceId) return 'thread-not-found';
      return thread.signalRunId === toRunId ? 'accepted' : 'run-closed';
    } catch (error) {
      throw this.#pendingSignalError('ENQUEUE_PENDING_SIGNAL', error, { threadId: message.threadId, id: message.id });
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
    const isSignalRun = `EXISTS (SELECT 1 FROM "${TABLE_THREADS}" WHERE id = ? AND "signalRunId" = ?)`;
    const takenThreadId = takenQueueThreadId(threadId);
    try {
      // Taken rows belong to the thread, not to a run. Without a fence, a second live run taking on this
      // thread is a bug outside storage that this does not guard against; with one, a run whose fence a
      // successor raised is refused. Rows of a run that ended without its close come back here,
      // consumed ones included, instead of staying out of reach.
      // With a fence, every statement is gated on it, in one batch behind its check.
      const [, claimed] = await this.#signalRunBatch(
        'claimPendingSignals',
        this.#signalRunFenceCheck(fence, runId, 'claimPendingSignals'),
        [
          {
            sql: `UPDATE "${TABLE_MESSAGES}" SET thread_id = ? WHERE thread_id = ? AND ${isSignalRun}`,
            args: [takenThreadId, pendingQueueThreadId(threadId), threadId, runId],
          },
          {
            // consumedIds can hold every signal a long run consumed, so it is bound as one JSON
            // array. Rows are sorted after the read.
            sql: `SELECT id, content, role, type, "createdAt", thread_id, ${THREAD_RESOURCE_ID_COLUMN}
                  FROM "${TABLE_MESSAGES}"
                  WHERE thread_id = ? AND id NOT IN (SELECT value FROM json_each(?)) AND ${isSignalRun}`,
            args: [threadId, takenThreadId, JSON.stringify(consumedIds), threadId, runId],
          },
        ],
      );
      return this.#parseSignalRows(threadId, claimed!.rows);
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#pendingSignalError('CLAIM_PENDING_SIGNALS', error, { threadId, runId });
    }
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
    const takenThreadId = takenQueueThreadId(threadId);
    try {
      // Taken rows belong to the thread. Only its signal run gives them back to pending; a later
      // close of an earlier run deletes what that run consumed. Without a fence, a second live run
      // taking on this thread is a bug outside storage that this does not guard against; with one, the
      // close is refused or changes nothing once the run lost the thread. The delete goes by id; ids are
      // assumed unique.
      // The move reads the signal run before the last statement clears it.
      const isSignalRun = `EXISTS (SELECT 1 FROM "${TABLE_THREADS}" WHERE id = ? AND "signalRunId" = ?)`;
      await this.#signalRunBatch('closeSignalRun', this.#signalRunFenceCheck(fence, runId, 'closeSignalRun'), [
        // A fenced close of a run that is no longer the signal run deletes nothing: whoever moved the
        // signal run on (`tryAdmitSignalRun` with this run as predecessor) settled its rows, and a
        // consumed id left under taken now belongs to that successor.
        fence
          ? {
              sql: `DELETE FROM "${TABLE_MESSAGES}"
                    WHERE thread_id = ? AND id IN (SELECT value FROM json_each(?)) AND ${isSignalRun}`,
              args: [takenThreadId, JSON.stringify(consumedIds), threadId, runId],
            }
          : {
              sql: `DELETE FROM "${TABLE_MESSAGES}" WHERE thread_id = ? AND id IN (SELECT value FROM json_each(?))`,
              args: [takenThreadId, JSON.stringify(consumedIds)],
            },
        {
          sql: `UPDATE "${TABLE_MESSAGES}" SET thread_id = ? WHERE thread_id = ? AND ${isSignalRun}`,
          args: [pendingQueueThreadId(threadId), takenThreadId, threadId, runId],
        },
        {
          sql: `UPDATE "${TABLE_MESSAGES}" SET thread_id = ? WHERE thread_id = ? AND ${isSignalRun}`,
          args: [pendingQueueThreadId(threadId), queuedQueueThreadId(threadId), threadId, runId],
        },
        {
          sql: `UPDATE "${TABLE_THREADS}" SET "signalRunId" = NULL WHERE id = ? AND "signalRunId" = ?`,
          args: [threadId, runId],
        },
      ]);
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#pendingSignalError('CLOSE_SIGNAL_RUN', error, { threadId, runId });
    }
  }

  /**
   * Runs a claim's or a close's statements as one batch, retried like `#write`. With `check`, every statement is
   * gated on the fence and the batch reads the fence first, so a refused call writes nothing and a remote database
   * sees one request.
   */
  #signalRunBatch(
    operation: string,
    check: RunFenceCheck | undefined,
    statements: SqliteStatement[],
  ): Promise<SqliteResultSet[]> {
    if (!check) return this.#write(operation, () => this.#client.batch(statements, 'write'));
    return this.#db.executeWriteOperationWithRetry(
      () =>
        runFencedBatch(
          this.#client,
          check,
          statements.map(statement => gateOnRunFence(statement, check)),
        ),
      operation,
    );
  }

  /** The check of a claim or close that carries `fence`: it must be `runId`'s current memory fence. */
  #signalRunFenceCheck(fence: RunFence | undefined, runId: string, operation: string): RunFenceCheck | undefined {
    if (!fence) return undefined;
    if (fence.runId !== runId) throw new RunFenceConflictError(fence, operation);
    return { claimsTable: TABLE_MEMORY_RUN_FENCES, fence, operation };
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
    // Both statements test the signal run in the batch's transaction, so a `setSignalRun` lands before or after both.
    const named =
      `thread_id IN (?, ?) AND id IN (SELECT value FROM json_each(?))` +
      (forRunId === undefined
        ? ''
        : ` AND NOT EXISTS (SELECT 1 FROM "${TABLE_THREADS}" WHERE id = ? AND "signalRunId" IS NOT NULL AND "signalRunId" <> ?)`);
    const args = [
      pendingQueueThreadId(threadId),
      queuedQueueThreadId(threadId),
      JSON.stringify(ids),
      ...(forRunId === undefined ? [] : [threadId, forRunId]),
    ];
    try {
      const [found] = await this.#write('cancelPendingSignals', () =>
        this.#client.batch(
          [
            { sql: `SELECT id FROM "${TABLE_MESSAGES}" WHERE ${named}`, args },
            { sql: `DELETE FROM "${TABLE_MESSAGES}" WHERE ${named}`, args },
          ],
          'write',
        ),
      );
      const deleted = new Set(found!.rows.map(row => row.id as string));
      return ids.filter(id => deleted.delete(id));
    } catch (error) {
      throw this.#pendingSignalError('CANCEL_PENDING_SIGNALS', error, { threadId });
    }
  }

  async listPendingSignals({ threadId }: { threadId: string }): Promise<MastraDBMessage[]> {
    assertNotQueueThreadId(threadId, 'listPendingSignals');
    try {
      const result = await this.#client.execute({
        sql: `SELECT id, content, role, type, "createdAt", thread_id, ${THREAD_RESOURCE_ID_COLUMN}
              FROM "${TABLE_MESSAGES}" WHERE thread_id IN (?, ?)`,
        args: [threadId, pendingQueueThreadId(threadId), queuedQueueThreadId(threadId)],
      });
      return this.#parseSignalRows(threadId, result.rows);
    } catch (error) {
      throw this.#pendingSignalError('LIST_PENDING_SIGNALS', error, { threadId });
    }
  }

  /**
   * Rows as messages of `threadId` with the thread's current resource, ordered by createdAt, then
   * id in code unit order. SQLite compares text as UTF-8 bytes, which orders some ids differently.
   */
  #parseSignalRows(threadId: string, rows: Record<string, unknown>[]): MastraDBMessage[] {
    return rows
      .map(row => {
        const { resourceId: _stored, ...message } = this.parseRow(row);
        const resourceId = row.threadResourceId;
        return { ...message, threadId, ...(typeof resourceId === 'string' && { resourceId }) } as MastraDBMessage;
      })
      .sort((a, b) => {
        const byCreatedAt = a.createdAt.getTime() - b.createdAt.getTime();
        if (byCreatedAt !== 0) return byCreatedAt;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
  }

  #pendingSignalError(operation: string, error: unknown, details: Record<string, string>): MastraError {
    return new MastraError(
      {
        id: createStorageErrorId('LIBSQL', operation, 'FAILED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details,
      },
      error,
    );
  }

  // ============================================
  // Observational Memory Methods
  // ============================================

  private getOMKey(threadId: string | null, resourceId: string): string {
    return threadId ? `thread:${threadId}` : `resource:${resourceId}`;
  }

  private parseOMRow(row: any): ObservationalMemoryRecord {
    return {
      id: row.id,
      scope: row.scope,
      threadId: row.threadId || null,
      resourceId: row.resourceId,
      createdAt: new Date(row.createdAt),
      updatedAt: new Date(row.updatedAt),
      lastObservedAt: row.lastObservedAt ? new Date(row.lastObservedAt) : undefined,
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
      isBufferingObservation:
        row.isBufferingObservation === true ||
        row.isBufferingObservation === 'true' ||
        row.isBufferingObservation === 1,
      isBufferingReflection:
        row.isBufferingReflection === true || row.isBufferingReflection === 'true' || row.isBufferingReflection === 1,
      lastBufferedAtTokens:
        typeof row.lastBufferedAtTokens === 'number'
          ? row.lastBufferedAtTokens
          : parseInt(String(row.lastBufferedAtTokens ?? '0'), 10) || 0,
      lastBufferedAtTime: row.lastBufferedAtTime ? new Date(String(row.lastBufferedAtTime)) : null,
      config: row.config ? JSON.parse(row.config) : {},
      metadata: row.metadata ? JSON.parse(row.metadata) : undefined,
      observedMessageIds: parseObservedMessageIds(row.observedMessageIds),
      observedTimezone: row.observedTimezone || undefined,
      supersededBy: row.supersededBy ?? null,
    };
  }

  /**
   * Runs one optimistic lifecycle write under the client write lock (in-process ordering).
   * `attempt` reads the rows it needs, then writes with statements guarded by those reads
   * (`#readOMRow`'s guard); it returns `OM_CAS_CONFLICT` when a guard matched no row because
   * another process changed the row in between, and the attempt reruns on fresh state.
   *
   * No interactive transaction is held across `await`s: the `libsql` driver is synchronous, so
   * an open write transaction makes any other connection's write in this process block the
   * event loop until `busy_timeout` (SQLITE_BUSY). Each statement or batch here runs in one call.
   *
   * With `fencedOperation`, a write made inside a run fence scope is fenced: each attempt first
   * checks the run's claim, and the attempt's reads put the claim into their guards, so a claim
   * taken over between the check and the write turns the write into a conflict and the next
   * attempt's check rejects it.
   */
  async #withOMCas<T>(
    operation: string,
    attempt: (attemptIndex: number, check: RunFenceCheck | undefined) => Promise<T | typeof OM_CAS_CONFLICT>,
    fencedOperation?: string,
  ): Promise<T> {
    const check = fencedOperation ? this.#runFenceCheck(undefined, fencedOperation) : undefined;
    // A SQLITE_BUSY rerun is as safe as a conflict rerun: every attempt re-reads before its guarded write.
    return this.#write(operation, async () => {
      for (let i = 0; i < OM_MAX_CAS_ATTEMPTS; i++) {
        if (check) await assertRunFence(this.#client, check);
        const result = await attempt(i, check);
        if (result !== OM_CAS_CONFLICT) return result;
        // An embedded replica reads locally; pull the other instance's write before re-reading.
        if (this.#embeddedReplica) await this.#client.sync?.();
      }
      throw new MastraError({
        id: createStorageErrorId('LIBSQL', operation, 'CONFLICT'),
        text: `Observational memory write kept conflicting with concurrent writers (${OM_MAX_CAS_ATTEMPTS} attempts)`,
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
      });
    });
  }

  /**
   * Whether a missing row may only be missing from this embedded replica's local copy: the first
   * attempt reads before any sync, so it returns a conflict to sync and read again instead of
   * acting on the absence.
   */
  #mayBeUnsynced(attemptIndex: number): boolean {
    return this.#embeddedReplica && attemptIndex === 0;
  }

  /**
   * With `check`, the guard also requires the run's claim to still match it, so a guarded write
   * made after the claim was taken over matches no row.
   */
  #toOMRow(result: { columns: string[]; rows: Record<string, unknown>[] }, check?: RunFenceCheck): OMRow | null {
    const row = result.rows?.[0];
    if (!row) return null;
    const columns = result.columns;
    // Every column as read: a write guarded by this matches only the unchanged row.
    const guard = {
      sql: columns.map(c => `"${c}" IS ?`).join(' AND '),
      args: columns.map(c => row[c] as InValue),
    };
    if (check) {
      guard.sql += ` AND EXISTS (SELECT 1 FROM ${check.claimsTable} WHERE runId = ? AND generation = ? AND ownerId = ?)`;
      guard.args.push(check.fence.runId, check.fence.generation, check.fence.ownerId);
    }
    return { record: this.parseOMRow(row), guard };
  }

  async #readOMRow(id: string, check?: RunFenceCheck): Promise<OMRow | null> {
    return this.#toOMRow(
      await this.#client.execute({ sql: `SELECT * FROM "${OM_TABLE}" WHERE id = ?`, args: [id] }),
      check,
    );
  }

  async #readOMHeadRow(lookupKey: string, check?: RunFenceCheck): Promise<OMRow | null> {
    return this.#toOMRow(
      await this.#client.execute({
        sql: `SELECT * FROM "${OM_TABLE}" WHERE "lookupKey" = ? ORDER BY ${OM_HEAD_ORDER} LIMIT 1`,
        args: [lookupKey],
      }),
      check,
    );
  }

  /** The live row a lifecycle write aimed at `row` lands on: the row itself while live, otherwise the head. */
  async #resolveLiveOMRow(row: OMRow, check?: RunFenceCheck): Promise<OMRow> {
    let current = row;
    for (let hop = 0; current.record.supersededBy; hop++) {
      const head =
        hop < OM_MAX_HEAD_HOPS
          ? await this.#readOMHeadRow(this.getOMKey(current.record.threadId, current.record.resourceId), check)
          : null;
      if (!head || head.record.id === current.record.id) {
        throw new MastraError({
          id: createStorageErrorId('LIBSQL', 'RESOLVE_OBSERVATIONAL_MEMORY_HEAD', 'FAILED'),
          text: `Observational memory record ${row.record.id} is superseded but no live head was found`,
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: row.record.id },
        });
      }
      current = head;
    }
    return current;
  }

  /**
   * Retire every live row of a lookup key that sorts after the canonical head, marking it
   * superseded by the head. Rows retired by older adapter versions (which never set
   * `supersededBy`) become frozen. One statement: the head it computes and the rows it retires
   * are read under the same SQLite write lock, so a concurrent rollover cannot leave a key
   * without a live row.
   */
  async #backfillSupersededBy(): Promise<void> {
    const headOf = `(SELECT h.id FROM "${OM_TABLE}" h WHERE h."lookupKey" = "${OM_TABLE}"."lookupKey" ORDER BY ${OM_HEAD_ORDER} LIMIT 1)`;
    const duplicated = `SELECT "lookupKey" FROM "${OM_TABLE}" WHERE "supersededBy" IS NULL GROUP BY "lookupKey" HAVING COUNT(*) > 1`;
    // Common case: nothing to backfill, so nothing is written.
    if (!(await this.#client.execute({ sql: duplicated, args: [] })).rows?.length) return;
    await this.#write('backfillSupersededBy', () =>
      this.#client.execute({
        sql: `UPDATE "${OM_TABLE}" SET "supersededBy" = ${headOf}
          WHERE "supersededBy" IS NULL AND "lookupKey" IN (${duplicated}) AND id <> ${headOf}`,
        args: [],
      }),
    );
  }

  /**
   * Create the next generation from the stored (live) row and retire it in one atomic batch,
   * guarded by the row as read. Buffered chunks move to the new generation (in order); the
   * cursor, buffering markers, flags, counters, config, and metadata carry over; buffered
   * reflection state does not (it is cleared on the retired row). Returns `OM_CAS_CONFLICT`
   * when the row changed since it was read.
   */
  async #rollOverObservationalMemory(
    storedRow: OMRow,
    observations: string,
    tokenCount: number,
    newRecordId: string | undefined,
    snapshotMetadata?: Record<string, unknown>,
  ): Promise<ObservationalMemoryRecord | typeof OM_CAS_CONFLICT> {
    const stored = storedRow.record;
    const id = newRecordId ?? crypto.randomUUID();
    const now = new Date();
    const chunks = Array.isArray(stored.bufferedObservationChunks) ? stored.bufferedObservationChunks : [];
    const lookupKey = this.getOMKey(stored.threadId, stored.resourceId);

    const record: ObservationalMemoryRecord = {
      id,
      scope: stored.scope,
      threadId: stored.threadId,
      resourceId: stored.resourceId,
      createdAt: now,
      updatedAt: now,
      // Carried verbatim: inventing a cursor would mark unobserved messages (and moved chunks) as observed.
      lastObservedAt: stored.lastObservedAt,
      originType: 'reflection',
      generationCount: stored.generationCount + 1,
      activeObservations: observations,
      bufferedObservationChunks: chunks.length > 0 ? chunks : undefined,
      totalTokensObserved: stored.totalTokensObserved,
      observationTokenCount: tokenCount,
      pendingMessageTokens: stored.pendingMessageTokens,
      isReflecting: false,
      isObserving: false,
      isBufferingObservation: stored.isBufferingObservation,
      isBufferingReflection: false,
      lastBufferedAtTokens: stored.lastBufferedAtTokens,
      lastBufferedAtTime: stored.lastBufferedAtTime,
      config: stored.config,
      // The caller's staged metadata (the durable observation cursor) is newer than the stored copy.
      metadata: snapshotMetadata ? { ...(stored.metadata ?? {}), ...snapshotMetadata } : stored.metadata,
      observedTimezone: stored.observedTimezone,
      supersededBy: null,
    };

    const [retired] = await this.#client.batch(
      [
        // Retire the stored row: chunks moved, buffered reflection consumed, liveness marker set (never cleared).
        {
          sql: `UPDATE "${OM_TABLE}" SET "supersededBy" = ?, "bufferedObservationChunks" = NULL,
            "bufferedReflection" = NULL, "bufferedReflectionTokens" = NULL,
            "bufferedReflectionInputTokens" = NULL, "reflectedObservationLineCount" = NULL, "updatedAt" = ?
            WHERE id = ? AND ${storedRow.guard.sql}`,
          args: [id, now.toISOString(), stored.id, ...storedRow.guard.args],
        },
        // Inserted only if the retire above applied (only it can point the old row at this id).
        {
          sql: `INSERT INTO "${OM_TABLE}" (
            id, "lookupKey", scope, "resourceId", "threadId",
            "activeObservations", "activeObservationsPendingUpdate",
            "originType", config, "generationCount", "lastObservedAt", "lastReflectionAt",
            "pendingMessageTokens", "totalTokensObserved", "observationTokenCount",
            "bufferedObservationChunks",
            "isObserving", "isReflecting", "isBufferingObservation", "isBufferingReflection", "lastBufferedAtTokens", "lastBufferedAtTime",
            "observedTimezone", metadata, "supersededBy", "createdAt", "updatedAt"
          ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM "${OM_TABLE}" WHERE id = ? AND "supersededBy" = ?)`,
          args: [
            id,
            lookupKey,
            record.scope,
            record.resourceId,
            record.threadId || null,
            observations,
            null,
            'reflection',
            JSON.stringify(record.config),
            record.generationCount,
            record.lastObservedAt ? record.lastObservedAt.toISOString() : null,
            now.toISOString(),
            record.pendingMessageTokens,
            record.totalTokensObserved,
            record.observationTokenCount,
            chunks.length > 0 ? JSON.stringify(chunks) : null,
            false, // isObserving
            false, // isReflecting
            record.isBufferingObservation,
            false, // isBufferingReflection
            record.lastBufferedAtTokens,
            record.lastBufferedAtTime ? new Date(record.lastBufferedAtTime).toISOString() : null,
            record.observedTimezone || null,
            record.metadata ? JSON.stringify(record.metadata) : null,
            null, // supersededBy
            now.toISOString(),
            now.toISOString(),
            stored.id,
            id,
          ],
        },
      ],
      'write',
    );
    return retired!.rowsAffected === 1 ? record : OM_CAS_CONFLICT;
  }

  async getObservationalMemory(threadId: string | null, resourceId: string): Promise<ObservationalMemoryRecord | null> {
    try {
      const lookupKey = this.getOMKey(threadId, resourceId);
      return (await this.#readOMHeadRow(lookupKey))?.record ?? null;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'GET_OBSERVATIONAL_MEMORY', 'FAILED'),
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

      const conditions = [`"lookupKey" = ?`];
      const args: InValue[] = [lookupKey];

      if (options?.recordId !== undefined) {
        conditions.push(`id = ?`);
        args.push(options.recordId);
      }
      if (options?.from) {
        conditions.push(`"createdAt" >= ?`);
        args.push(options.from.toISOString());
      }
      if (options?.to) {
        conditions.push(`"createdAt" <= ?`);
        args.push(options.to.toISOString());
      }

      if (options?.groupId !== undefined) {
        conditions.push(`(instr("activeObservations", ?) > 0 OR EXISTS (
          SELECT 1 FROM json_each("bufferedObservationChunks") AS chunk
          WHERE instr(json_extract(chunk.value, '$.observations'), ?) > 0
        ))`);
        const prefix = `<observation-group id="${options.groupId}"`;
        args.push(prefix, prefix);
      }
      if (options?.beforeGeneration !== undefined) {
        conditions.push(`"generationCount" < ?`);
        args.push(options.beforeGeneration);
      }
      if (options?.afterGeneration !== undefined) {
        conditions.push(`"generationCount" > ?`);
        args.push(options.afterGeneration);
      }
      const direction = options?.sortDirection === 'ASC' ? 'ASC' : 'DESC';
      args.push(limit);
      let sql = `SELECT * FROM "${OM_TABLE}" WHERE ${conditions.join(' AND ')} ORDER BY "generationCount" ${direction}, "createdAt" ASC, id ASC LIMIT ?`;

      if (options?.offset != null) {
        args.push(options.offset);
        sql += ` OFFSET ?`;
      }

      const result = await this.#client.execute({ sql, args });
      if (!result.rows) return [];
      return result.rows.map(row => this.parseOMRow(row));
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'GET_OBSERVATIONAL_MEMORY_HISTORY', 'FAILED'),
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

      return await this.#withOMCas('INITIALIZE_OBSERVATIONAL_MEMORY', async () => {
        const existing = (await this.#readOMHeadRow(lookupKey))?.record ?? null;
        if (existing) return existing;
        // Insert only while the key has no live record. One statement, so SQLite's database write
        // lock makes it atomic against initializers in other processes.
        const inserted = await this.#client.execute({
          sql: `INSERT INTO "${OM_TABLE}" (
            id, "lookupKey", scope, "resourceId", "threadId",
            "activeObservations", "activeObservationsPendingUpdate",
            "originType", config, "generationCount", "lastObservedAt", "lastReflectionAt",
            "pendingMessageTokens", "totalTokensObserved", "observationTokenCount",
            "isObserving", "isReflecting", "isBufferingObservation", "isBufferingReflection", "lastBufferedAtTokens", "lastBufferedAtTime",
            "observedTimezone", "createdAt", "updatedAt"
          ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM "${OM_TABLE}" WHERE "lookupKey" = ? AND "supersededBy" IS NULL)`,
          args: [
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
            false, // isBufferingObservation
            false, // isBufferingReflection
            0, // lastBufferedAtTokens
            null, // lastBufferedAtTime
            input.observedTimezone || null,
            now.toISOString(),
            now.toISOString(),
            lookupKey,
          ],
        });
        if (inserted.rowsAffected === 1) return record;
        // Another initializer won. Its row may not be in an embedded replica's local copy yet, or the
        // key may have been cleared since; rerun (syncing first on a replica) rather than return a
        // record that was never stored.
        return (await this.#readOMHeadRow(lookupKey))?.record ?? OM_CAS_CONFLICT;
      });
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'INITIALIZE_OBSERVATIONAL_MEMORY', 'FAILED'),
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
      await this.#write('insertObservationalMemoryRecord', () =>
        this.#client.execute({
          sql: `INSERT INTO "${OM_TABLE}" (
            id, "lookupKey", scope, "resourceId", "threadId",
            "activeObservations", "activeObservationsPendingUpdate",
            "originType", config, "generationCount", "lastObservedAt", "lastReflectionAt",
            "pendingMessageTokens", "totalTokensObserved", "observationTokenCount",
            "observedMessageIds", "bufferedObservationChunks",
            "bufferedReflection", "bufferedReflectionTokens", "bufferedReflectionInputTokens",
            "reflectedObservationLineCount",
            "isObserving", "isReflecting", "isBufferingObservation", "isBufferingReflection",
            "lastBufferedAtTokens", "lastBufferedAtTime",
            "observedTimezone", metadata, "supersededBy", "createdAt", "updatedAt"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            record.id,
            lookupKey,
            record.scope,
            record.resourceId,
            record.threadId || null,
            record.activeObservations || '',
            null,
            record.originType || 'initial',
            record.config ? JSON.stringify(record.config) : null,
            record.generationCount || 0,
            record.lastObservedAt ? record.lastObservedAt.toISOString() : null,
            null,
            record.pendingMessageTokens || 0,
            record.totalTokensObserved || 0,
            record.observationTokenCount || 0,
            record.observedMessageIds ? JSON.stringify(record.observedMessageIds) : null,
            record.bufferedObservationChunks ? JSON.stringify(record.bufferedObservationChunks) : null,
            record.bufferedReflection || null,
            record.bufferedReflectionTokens ?? null,
            record.bufferedReflectionInputTokens ?? null,
            record.reflectedObservationLineCount ?? null,
            record.isObserving || false,
            record.isReflecting || false,
            record.isBufferingObservation || false,
            record.isBufferingReflection || false,
            record.lastBufferedAtTokens || 0,
            record.lastBufferedAtTime ? record.lastBufferedAtTime.toISOString() : null,
            record.observedTimezone || null,
            record.metadata ? JSON.stringify(record.metadata) : null,
            record.supersededBy ?? null,
            record.createdAt.toISOString(),
            record.updatedAt.toISOString(),
          ],
        }),
      );
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'INSERT_OBSERVATIONAL_MEMORY_RECORD', 'FAILED'),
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
      const now = new Date();
      const observedMessageIdsJson = input.observedMessageIds ? JSON.stringify(input.observedMessageIds) : null;

      return await this.#withOMCas(
        'UPDATE_ACTIVE_OBSERVATIONS',
        async (attemptIndex, check) => {
          const row = await this.#readOMRow(input.id, check);
          if (!row) {
            if (this.#mayBeUnsynced(attemptIndex)) return OM_CAS_CONFLICT;
            throw new MastraError({
              id: createStorageErrorId('LIBSQL', 'UPDATE_ACTIVE_OBSERVATIONS', 'NOT_FOUND'),
              text: `Observational memory record not found: ${input.id}`,
              domain: ErrorDomain.STORAGE,
              category: ErrorCategory.THIRD_PARTY,
              details: { id: input.id },
            });
          }
          const stored = row.record;
          if (stored.supersededBy) return { applied: false, reason: 'retired' as const };
          if (
            input.expectedActiveObservations !== undefined &&
            input.expectedActiveObservations !== stored.activeObservations
          ) {
            return { applied: false, reason: 'conflict' as const };
          }

          // The cursor never moves backward.
          const lastObservedAt = maxObservationCursor(stored.lastObservedAt, input.lastObservedAt)!;
          const updated = await this.#client.execute({
            sql: `UPDATE "${OM_TABLE}" SET
            "activeObservations" = ?,
            "lastObservedAt" = ?,
            "pendingMessageTokens" = 0,
            "observationTokenCount" = ?,
            "totalTokensObserved" = "totalTokensObserved" + ?,
            "observedMessageIds" = ?,
            "updatedAt" = ?
          WHERE id = ? AND ${row.guard.sql}`,
            args: [
              input.observations,
              lastObservedAt.toISOString(),
              input.tokenCount,
              input.tokenCount,
              observedMessageIdsJson,
              now.toISOString(),
              input.id,
              ...row.guard.args,
            ],
          });
          return updated.rowsAffected === 1 ? { applied: true } : OM_CAS_CONFLICT;
        },
        'commitActiveObservations',
      );
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'UPDATE_ACTIVE_OBSERVATIONS', 'FAILED'),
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
      return await this.#withOMCas(
        'CREATE_REFLECTION_GENERATION',
        async (attemptIndex, check) => {
          const { currentRecord } = input;
          const row = await this.#readOMRow(currentRecord.id, check);
          if (!row) return this.#mayBeUnsynced(attemptIndex) ? OM_CAS_CONFLICT : currentRecord;
          const stored = row.record;
          // A retired snapshot creates nothing; the caller adopts the head.
          if (stored.supersededBy) return (await this.#resolveLiveOMRow(row, check)).record;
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
          return this.#rollOverObservationalMemory(
            row,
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
          id: createStorageErrorId('LIBSQL', 'CREATE_REFLECTION_GENERATION', 'FAILED'),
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
      const result = await this.#write('setReflectingFlag', () =>
        this.#client.execute({
          sql: `UPDATE "${OM_TABLE}" SET "isReflecting" = ?, "updatedAt" = ? WHERE id = ?`,
          args: [isReflecting, new Date().toISOString(), id],
        }),
      );

      if (result.rowsAffected === 0) {
        throw new MastraError({
          id: createStorageErrorId('LIBSQL', 'SET_REFLECTING_FLAG', 'NOT_FOUND'),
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
          id: createStorageErrorId('LIBSQL', 'SET_REFLECTING_FLAG', 'FAILED'),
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
      const result = await this.#write('setObservingFlag', () =>
        this.#client.execute({
          sql: `UPDATE "${OM_TABLE}" SET "isObserving" = ?, "updatedAt" = ? WHERE id = ?`,
          args: [isObserving, new Date().toISOString(), id],
        }),
      );

      if (result.rowsAffected === 0) {
        throw new MastraError({
          id: createStorageErrorId('LIBSQL', 'SET_OBSERVING_FLAG', 'NOT_FOUND'),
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
          id: createStorageErrorId('LIBSQL', 'SET_OBSERVING_FLAG', 'FAILED'),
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
      await this.#withOMCas('SET_BUFFERING_OBSERVATION_FLAG', async attemptIndex => {
        const row = await this.#readOMRow(id);
        if (!row) {
          if (this.#mayBeUnsynced(attemptIndex)) return OM_CAS_CONFLICT;
          throw new MastraError({
            id: createStorageErrorId('LIBSQL', 'SET_BUFFERING_OBSERVATION_FLAG', 'NOT_FOUND'),
            text: `Observational memory record not found: ${id}`,
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.THIRD_PARTY,
            details: { id, isBuffering, lastBufferedAtTokens: lastBufferedAtTokens ?? null },
          });
        }
        // A retired id is redirected to the head; the write only lands while that row is live.
        const target = (await this.#resolveLiveOMRow(row)).record;
        const nowStr = new Date().toISOString();
        const updated =
          lastBufferedAtTokens !== undefined
            ? await this.#client.execute({
                sql: `UPDATE "${OM_TABLE}" SET "isBufferingObservation" = ?, "lastBufferedAtTokens" = ?, "updatedAt" = ? WHERE id = ? AND "supersededBy" IS NULL`,
                args: [isBuffering, lastBufferedAtTokens, nowStr, target.id],
              })
            : await this.#client.execute({
                sql: `UPDATE "${OM_TABLE}" SET "isBufferingObservation" = ?, "updatedAt" = ? WHERE id = ? AND "supersededBy" IS NULL`,
                args: [isBuffering, nowStr, target.id],
              });
        return updated.rowsAffected === 1 ? undefined : OM_CAS_CONFLICT;
      });
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'SET_BUFFERING_OBSERVATION_FLAG', 'FAILED'),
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
      const result = await this.#write('setBufferingReflectionFlag', () =>
        this.#client.execute({
          sql: `UPDATE "${OM_TABLE}" SET "isBufferingReflection" = ?, "updatedAt" = ? WHERE id = ?`,
          args: [isBuffering, new Date().toISOString(), id],
        }),
      );

      if (result.rowsAffected === 0) {
        throw new MastraError({
          id: createStorageErrorId('LIBSQL', 'SET_BUFFERING_REFLECTION_FLAG', 'NOT_FOUND'),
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
          id: createStorageErrorId('LIBSQL', 'SET_BUFFERING_REFLECTION_FLAG', 'FAILED'),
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
      await this.#write('clearObservationalMemory', () =>
        this.#client.execute({
          sql: `DELETE FROM "${OM_TABLE}" WHERE "lookupKey" = ?`,
          args: [lookupKey],
        }),
      );
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'CLEAR_OBSERVATIONAL_MEMORY', 'FAILED'),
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
      await this.#withOMCas('SET_PENDING_MESSAGE_TOKENS', async attemptIndex => {
        const row = await this.#readOMRow(id);
        if (!row) {
          if (this.#mayBeUnsynced(attemptIndex)) return OM_CAS_CONFLICT;
          throw new MastraError({
            id: createStorageErrorId('LIBSQL', 'SET_PENDING_MESSAGE_TOKENS', 'NOT_FOUND'),
            text: `Observational memory record not found: ${id}`,
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.THIRD_PARTY,
            details: { id, tokenCount },
          });
        }
        // A retired id is redirected to the head; the write only lands while that row is live.
        const target = (await this.#resolveLiveOMRow(row)).record;
        const updated = await this.#client.execute({
          sql: `UPDATE "${OM_TABLE}" SET "pendingMessageTokens" = ?, "updatedAt" = ? WHERE id = ? AND "supersededBy" IS NULL`,
          args: [tokenCount, new Date().toISOString(), target.id],
        });
        return updated.rowsAffected === 1 ? undefined : OM_CAS_CONFLICT;
      });
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'SET_PENDING_MESSAGE_TOKENS', 'FAILED'),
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
      await this.#withOMCas('UPDATE_OM_CONFIG', async attemptIndex => {
        // Read current config
        const selectResult = await this.#client.execute({
          sql: `SELECT config FROM "${OM_TABLE}" WHERE id = ?`,
          args: [input.id],
        });

        if (selectResult.rows.length === 0) {
          if (this.#mayBeUnsynced(attemptIndex)) return OM_CAS_CONFLICT;
          throw new MastraError({
            id: createStorageErrorId('LIBSQL', 'UPDATE_OM_CONFIG', 'NOT_FOUND'),
            text: `Observational memory record not found: ${input.id}`,
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.THIRD_PARTY,
            details: { id: input.id },
          });
        }

        const row = selectResult.rows[0] as any;
        const existing: Record<string, unknown> = row.config ? JSON.parse(row.config) : {};
        const merged = this.deepMergeConfig(existing, input.config);

        // Guarded by the config as read, so a concurrent config update is merged, not overwritten.
        const updated = await this.#client.execute({
          sql: `UPDATE "${OM_TABLE}" SET config = ?, "updatedAt" = ? WHERE id = ? AND config IS ?`,
          args: [JSON.stringify(merged), new Date().toISOString(), input.id, row.config ?? null],
        });
        return updated.rowsAffected === 1 ? undefined : OM_CAS_CONFLICT;
      });
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'UPDATE_OM_CONFIG', 'FAILED'),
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
      const nowStr = new Date().toISOString();

      return await this.#withOMCas(
        'UPDATE_BUFFERED_OBSERVATIONS',
        async (attemptIndex, check) => {
          const row = await this.#readOMRow(input.id, check);
          if (!row) {
            if (this.#mayBeUnsynced(attemptIndex)) return OM_CAS_CONFLICT;
            throw new MastraError({
              id: createStorageErrorId('LIBSQL', 'UPDATE_BUFFERED_OBSERVATIONS', 'NOT_FOUND'),
              text: `Observational memory record not found: ${input.id}`,
              domain: ErrorDomain.STORAGE,
              category: ErrorCategory.THIRD_PARTY,
              details: { id: input.id },
            });
          }
          // A retired id is redirected to the head.
          const targetRow = await this.#resolveLiveOMRow(row, check);
          const target = targetRow.record;
          const existingChunks = Array.isArray(target.bufferedObservationChunks)
            ? target.bufferedObservationChunks
            : [];

          // Skip a retried append (same cycle) and a chunk the cursor already wholly covers.
          if (
            existingChunks.some(existing => existing.cycleId === input.chunk.cycleId) ||
            isBufferedChunkCoveredByCursor(input.chunk.lastObservedAt, target.lastObservedAt)
          ) {
            return { persisted: false, recordId: target.id };
          }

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

          // lastBufferedAtTime never moves backward.
          const lastBufferedAtTime = maxObservationCursor(target.lastBufferedAtTime, input.lastBufferedAtTime);
          const updated = await this.#client.execute({
            sql: `UPDATE "${OM_TABLE}" SET
            "bufferedObservationChunks" = ?,
            "lastBufferedAtTime" = ?,
            "updatedAt" = ?
          WHERE id = ? AND ${targetRow.guard.sql}`,
            args: [
              JSON.stringify([...existingChunks, newChunk]),
              lastBufferedAtTime ? lastBufferedAtTime.toISOString() : null,
              nowStr,
              target.id,
              ...targetRow.guard.args,
            ],
          });
          return updated.rowsAffected === 1 ? { persisted: true, recordId: target.id } : OM_CAS_CONFLICT;
        },
        'appendBufferedObservations',
      );
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'UPDATE_BUFFERED_OBSERVATIONS', 'FAILED'),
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
      const nowStr = new Date().toISOString();

      return await this.#withOMCas(
        'SWAP_BUFFERED_TO_ACTIVE',
        async (attemptIndex, check) => {
          // Get current record
          const current = await this.#client.execute({
            sql: `SELECT * FROM "${OM_TABLE}" WHERE id = ?`,
            args: [input.id],
          });

          if (!current.rows || current.rows.length === 0) {
            if (this.#mayBeUnsynced(attemptIndex)) return OM_CAS_CONFLICT;
            throw new MastraError({
              id: createStorageErrorId('LIBSQL', 'SWAP_BUFFERED_TO_ACTIVE', 'NOT_FOUND'),
              text: `Observational memory record not found: ${input.id}`,
              domain: ErrorDomain.STORAGE,
              category: ErrorCategory.THIRD_PARTY,
              details: { id: input.id },
            });
          }

          const row = current.rows[0]!;
          const guard = this.#toOMRow(current, check)!.guard;
          const emptyResult: SwapBufferedToActiveResult = {
            chunksActivated: 0,
            messageTokensActivated: 0,
            observationTokensActivated: 0,
            messagesActivated: 0,
            activatedCycleIds: [],
            activatedMessageIds: [],
          };
          // A retired record is frozen: activation reports it and writes nothing.
          if (row.supersededBy) {
            return { ...emptyResult, retired: true };
          }

          // Activation always works on the stored list, so a chunk appended after the caller
          // read the record is never dropped. Caller-provided chunks only override token weights.
          let persistedChunks: BufferedObservationChunk[] = [];
          if (row.bufferedObservationChunks) {
            try {
              const parsed =
                typeof row.bufferedObservationChunks === 'string'
                  ? JSON.parse(row.bufferedObservationChunks)
                  : row.bufferedObservationChunks;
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

          let chunksToActivate: number;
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
          const activatedTokens = activatedChunks.reduce((sum, c) => sum + c.tokenCount, 0);
          const activatedMessageTokens = activatedChunks.reduce((sum, c) => sum + (c.messageTokens ?? 0), 0);
          const activatedMessageCount = activatedChunks.reduce((sum, c) => sum + c.messageIds.length, 0);
          const activatedCycleIds = activatedChunks.map(c => c.cycleId).filter((id): id is string => !!id);
          const activatedMessageIds = activatedChunks.flatMap(c => c.messageIds ?? []);

          // Derive lastObservedAt from the latest activated chunk, or use provided value
          const latestChunk = activatedChunks[activatedChunks.length - 1];
          const lastObservedAt =
            input.lastObservedAt ?? (latestChunk?.lastObservedAt ? new Date(latestChunk.lastObservedAt) : new Date());
          // The stored cursor never moves backward (a sync observation may already be past this chunk).
          const lastObservedAtStr = maxObservationCursor(
            row.lastObservedAt as string | null,
            lastObservedAt,
          )!.toISOString();

          // Get existing values
          const existingActive = (row.activeObservations as string) || '';
          const existingTokenCount = Number(row.observationTokenCount || 0);

          // Calculate new values
          const boundary = `\n\n--- message boundary (${lastObservedAt.toISOString()}) ---\n\n`;
          const newActive = existingActive ? `${existingActive}${boundary}${activatedContent}` : activatedContent;
          const newTokenCount = existingTokenCount + activatedTokens;
          // NOTE: We intentionally do NOT add message IDs to observedMessageIds during buffered activation.
          // Buffered chunks represent observations of messages as they were at buffering time.
          // With streaming, messages grow after buffering, so we rely on lastObservedAt for filtering.
          // New content after lastObservedAt will be picked up in subsequent observations.

          // Decrement pending message tokens (clamped to zero)
          const existingPending = Number(row.pendingMessageTokens || 0);
          const newPending = Math.max(0, existingPending - activatedMessageTokens);

          // Guarded by the row as read: a concurrent append, swap, or rollover forces a fresh read.
          const updateResult = await this.#client.execute({
            sql: `UPDATE "${OM_TABLE}" SET
              "activeObservations" = ?,
              "observationTokenCount" = ?,
              "pendingMessageTokens" = ?,
              "bufferedObservationChunks" = ?,
              "lastObservedAt" = ?,
              "updatedAt" = ?
            WHERE id = ? AND ${guard.sql}`,
            args: [
              newActive,
              newTokenCount,
              newPending,
              remainingChunks.length > 0 ? JSON.stringify(remainingChunks) : null,
              lastObservedAtStr,
              nowStr,
              input.id,
              ...guard.args,
            ],
          });

          if (updateResult.rowsAffected === 0) {
            return OM_CAS_CONFLICT;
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
        },
        'swapBufferedToActive',
      );
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'SWAP_BUFFERED_TO_ACTIVE', 'FAILED'),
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
      const nowStr = new Date().toISOString();

      const result = await this.#fencedWrite(
        'updateBufferedReflection',
        this.#runFenceCheck(undefined, 'updateBufferedReflection'),
        writer =>
          writer.execute({
            sql: `UPDATE "${OM_TABLE}" SET
            "bufferedReflection" = CASE
              WHEN "bufferedReflection" IS NOT NULL AND "bufferedReflection" != ''
              THEN "bufferedReflection" || char(10) || char(10) || ?
              ELSE ?
            END,
            "bufferedReflectionTokens" = COALESCE("bufferedReflectionTokens", 0) + ?,
            "bufferedReflectionInputTokens" = COALESCE("bufferedReflectionInputTokens", 0) + ?,
            "reflectedObservationLineCount" = ?,
            "updatedAt" = ?
          WHERE id = ?`,
            args: [
              input.reflection,
              input.reflection,
              input.tokenCount,
              input.inputTokenCount,
              input.reflectedObservationLineCount,
              nowStr,
              input.id,
            ],
          }),
      );

      if (result.rowsAffected === 0) {
        throw new MastraError({
          id: createStorageErrorId('LIBSQL', 'UPDATE_BUFFERED_REFLECTION', 'NOT_FOUND'),
          text: `Observational memory record not found: ${input.id}`,
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: input.id },
        });
      }
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'UPDATE_BUFFERED_REFLECTION', 'FAILED'),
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
      return await this.#withOMCas(
        'SWAP_BUFFERED_REFLECTION_TO_ACTIVE',
        async (attemptIndex, check) => {
          const { currentRecord } = input;
          const row = await this.#readOMRow(currentRecord.id, check);
          if (!row) return this.#mayBeUnsynced(attemptIndex) ? OM_CAS_CONFLICT : currentRecord;
          const stored = row.record;
          // A retired snapshot creates nothing; the caller adopts the head.
          if (stored.supersededBy) return (await this.#resolveLiveOMRow(row, check)).record;

          const bufferedReflection = stored.bufferedReflection || '';
          if (!bufferedReflection) {
            throw new MastraError({
              id: createStorageErrorId('LIBSQL', 'SWAP_BUFFERED_REFLECTION_TO_ACTIVE', 'NO_CONTENT'),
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

          // The rollover also clears the buffered reflection on the retired record.
          const successor = await this.#rollOverObservationalMemory(
            row,
            newObservations,
            tokenCount,
            input.newRecordId,
          );
          if (successor === OM_CAS_CONFLICT) return successor;
          return withBufferedReflectionVerified(successor, currentRecord);
        },
        'swapBufferedReflectionToActive',
      );
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'SWAP_BUFFERED_REFLECTION_TO_ACTIVE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: input.currentRecord.id },
        },
        error,
      );
    }
  }
}

/**
 * Databases that gained the observedMessageIds column through a migration got a '{}' default, so rows
 * written without the column (such as reflection generations) read back as an object. Only arrays count.
 */
function parseObservedMessageIds(value: unknown): string[] | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const parsed = JSON.parse(value);
  return Array.isArray(parsed) ? parsed : undefined;
}
