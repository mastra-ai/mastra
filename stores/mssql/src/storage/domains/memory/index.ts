import { withObservationalMemoryLifecycleColumns } from '@internal/core/memory';
import type { UpdateActiveObservationsResult, UpdateBufferedObservationsResult } from '@internal/core/memory';
import { MessageList } from '@mastra/core/agent';
import type { MastraMessageContentV2 } from '@mastra/core/agent';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { MastraMessageV1, MastraDBMessage, StorageThreadType } from '@mastra/core/memory';
import {
  assertNotQueueThreadId,
  createStorageErrorId,
  isQueueThreadId,
  isRunFenceConflictError,
  pendingQueueThreadId,
  queuedQueueThreadId,
  takenQueueThreadId,
  MemoryStorage,
  OBSERVATIONAL_MEMORY_TABLE_SCHEMA,
  TABLE_OBSERVATIONAL_MEMORY,
  normalizePerPage,
  calculatePagination,
  resolveRunFence,
  RunFenceConflictError,
  validateStorageMetadataFilter,
  RUN_FENCING_TABLE_SCHEMAS,
  TABLE_MEMORY_RUN_FENCES,
  TABLE_MESSAGES,
  TABLE_RESOURCES,
  TABLE_THREADS,
  TABLE_SCHEMAS,
  executeRetentionPrune,
  resolveRetentionTargets,
  retentionCutoffMs,
} from '@mastra/core/storage';
import type {
  CreateObservationalMemoryInput,
  CreateReflectionGenerationInput,
  ObservationalMemoryHistoryOptions,
  ObservationalMemoryRecord,
  StorageListMessagesByResourceIdInput,
  SwapBufferedReflectionToActiveInput,
  SwapBufferedToActiveInput,
  SwapBufferedToActiveResult,
  UpdateActiveObservationsInput,
  UpdateBufferedObservationsInput,
  UpdateBufferedReflectionInput,
  UpdateObservationalMemoryConfigInput,
  StorageResourceType,
  StorageListMessagesInput,
  StorageListMessagesOutput,
  StorageListThreadsInput,
  StorageListThreadsOutput,
  StorageMetadataFilter,
  CreateIndexOptions,
  PendingSignalEnqueueResult,
  RunFence,
  StorageCloneThreadInput,
  StorageColumn,
  StorageCopyThreadOutput,
  TABLE_NAMES,
  ThreadCloneMetadata,
  TryAdmitSignalRunArgs,
  TryAdmitSignalRunResult,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
} from '@mastra/core/storage';
import sql from 'mssql';
import { EXACT_COLLATION, MssqlDB, resolveMssqlConfig } from '../../db';
import type { MssqlDomainConfig } from '../../db';
import {
  assertRunFence,
  DB_NOW_MS,
  inTransaction,
  isDuplicateKeyError,
  retryWriteRace,
  withRunFence,
} from '../../db/run-fencing';
import type { Queryable } from '../../db/run-fencing';
import { getTableName, getSchemaName, buildDateRangeFilter, prepareWhereClause } from '../utils';
import { MssqlObservationalMemory } from './observational-memory';

function bindMssqlMetadataParams(request: sql.Request, params: Record<string, unknown>): void {
  for (const [paramName, paramValue] of Object.entries(params)) {
    request.input(paramName, paramValue);
  }
}

function buildMssqlMessageMetadataFilter(metadataFilter: StorageMetadataFilter | undefined): {
  clauses: string[];
  params: Record<string, unknown>;
} {
  if (!metadataFilter) return { clauses: [], params: {} };

  const clauses: string[] = [];
  const params: Record<string, unknown> = {};

  Object.entries(metadataFilter).forEach(([key, value], index) => {
    const keyParam = `metadataKey${index}`;
    params[keyParam] = key;
    clauses.push('ISJSON(content) = 1');

    if (value === null) {
      clauses.push(`EXISTS (SELECT 1 FROM OPENJSON(content, '$.metadata') WHERE [key] = @${keyParam} AND [type] = 0)`);
      return;
    }

    const valueParam = `metadataValue${index}`;
    params[valueParam] = String(value);
    const jsonType = typeof value === 'string' ? 1 : typeof value === 'number' ? 2 : 3;
    clauses.push(
      `EXISTS (SELECT 1 FROM OPENJSON(content, '$.metadata') WHERE [key] = @${keyParam} AND [type] = ${jsonType} AND [value] = @${valueParam})`,
    );
  });

  return { clauses, params };
}

/**
 * Pending-signal columns of the threads table. They are not part of core's shared table schemas, so
 * `init()` adds them to new and existing tables alike.
 */
const SIGNAL_THREAD_COLUMNS: Record<string, StorageColumn> = {
  signalRunId: { type: 'text', nullable: true },
};

/**
 * `items` in the byte order of their ids. Every transaction that locks several rows of one table by
 * id locks them in this order, so two of them cannot wait on each other.
 */
function sortInLockOrder<T>(items: T[], idOf: (item: T) => string): T[] {
  return items
    .map(item => ({ item, key: Buffer.from(idOf(item)) }))
    .sort((a, b) => Buffer.compare(a.key, b.key))
    .map(({ item }) => item);
}

/** Rolls back the transaction of `tryAdmitSignalRun` and carries the answer to return. */
class SignalRunAdmissionRollback extends Error {
  constructor(readonly answer: TryAdmitSignalRunResult) {
    super('signal run admission rolled back');
  }
}

/** Message ids per statement, under SQL Server's 2,100 parameters per request. */
const MESSAGE_ID_BATCH_SIZE = 1_000;

/** The ids in the JSON array parameter `name`, which a request's limit of 2,100 parameters does not cap. */
const idsIn = (name: string) => `(SELECT [value] COLLATE DATABASE_DEFAULT FROM OPENJSON(@${name}))`;

export class MemoryMSSQL extends MemoryStorage {
  override readonly supportsPartialThreadUpdate = true;
  override readonly supportsAtomicWorkingMemoryMerge = true;
  override readonly supportsPendingSignals = true;
  override readonly supportsObservationalMemory = true;
  override readonly supportsObservationalMemoryHistorySearch = true;
  private pool: sql.ConnectionPool;
  #om: MssqlObservationalMemory;
  private schema?: string;
  private db: MssqlDB;
  private needsConnect: boolean;
  private skipDefaultIndexes?: boolean;
  private indexes?: CreateIndexOptions[];

  /** Tables managed by this domain */
  static readonly MANAGED_TABLES = [TABLE_THREADS, TABLE_MESSAGES, TABLE_RESOURCES] as const;

  /**
   * Tables `prune()` can clean up. Run fences anchor on `retiredAt` (epoch ms), which stays NULL until the
   * execution holding the fence settles, so a running execution's fence is
   * never pruned.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    runFences: { table: TABLE_MEMORY_RUN_FENCES, column: 'retiredAt', indexed: false, anchorType: 'epoch-ms' },
  };

  private _parseAndFormatMessages(messages: any[], format?: 'v1' | 'v2') {
    // Parse content back to objects if they were stringified during storage
    const messagesWithParsedContent = messages.map(message => {
      if (typeof message.content === 'string') {
        try {
          return { ...message, content: JSON.parse(message.content) };
        } catch {
          // If parsing fails, leave as string (V1 message)
          return message;
        }
      }
      return message;
    });

    // Remove seq_id from all messages before formatting
    const cleanMessages = messagesWithParsedContent.map(({ seq_id, ...rest }) => rest);

    // Use MessageList to ensure proper structure for both v1 and v2
    const list = new MessageList().add(cleanMessages, 'memory');
    return format === 'v2' ? list.get.all.db() : list.get.all.v1();
  }

  constructor(config: MssqlDomainConfig) {
    super();
    const { pool, schemaName, skipDefaultIndexes, indexes, needsConnect } = resolveMssqlConfig(config);
    this.pool = pool;
    this.schema = schemaName;
    this.db = new MssqlDB({ pool, schemaName, skipDefaultIndexes });
    this.#om = new MssqlObservationalMemory({
      pool,
      schema: schemaName,
      assertFence: (transaction, operation) => this.#assertFence(transaction, undefined, operation),
    });
    this.needsConnect = needsConnect;
    this.skipDefaultIndexes = skipDefaultIndexes;
    // Filter indexes to only those for tables managed by this domain
    this.indexes = indexes?.filter(idx => (MemoryMSSQL.MANAGED_TABLES as readonly string[]).includes(idx.table));
  }

  async init(): Promise<void> {
    if (this.needsConnect) {
      await this.pool.connect();
      this.needsConnect = false;
    }
    const threadsSchema = { ...TABLE_SCHEMAS[TABLE_THREADS], ...SIGNAL_THREAD_COLUMNS };
    await this.db.createTable({ tableName: TABLE_THREADS, schema: threadsSchema });
    await this.db.alterTable({
      tableName: TABLE_THREADS,
      schema: threadsSchema,
      ifNotExists: Object.keys(SIGNAL_THREAD_COLUMNS),
    });
    await this.db.createTable({ tableName: TABLE_MESSAGES, schema: TABLE_SCHEMAS[TABLE_MESSAGES] });
    await this.db.createTable({ tableName: TABLE_RESOURCES, schema: TABLE_SCHEMAS[TABLE_RESOURCES] });
    await this.db.createTable({
      tableName: TABLE_MEMORY_RUN_FENCES as TABLE_NAMES,
      schema: RUN_FENCING_TABLE_SCHEMAS[TABLE_MEMORY_RUN_FENCES],
    });
    await this.#initObservationalMemoryTable();
    await this.createDefaultIndexes();
    await this.createCustomIndexes();
  }

  /** Creates or upgrades the observational memory table and its head-lookup index. */
  async #initObservationalMemoryTable(): Promise<void> {
    const schema = withObservationalMemoryLifecycleColumns(
      OBSERVATIONAL_MEMORY_TABLE_SCHEMA[TABLE_OBSERVATIONAL_MEMORY],
    );
    if (!schema) return;
    const tableName = TABLE_OBSERVATIONAL_MEMORY as TABLE_NAMES;
    await this.db.createTable({ tableName, schema });
    await this.db.alterTable({ tableName, schema, ifNotExists: Object.keys(schema) });
    if (this.skipDefaultIndexes) return;
    // No schema prefix: index names only need to be unique per table, and a long schema name
    // would push a prefixed name past the 63-character identifier limit.
    await this.db.createIndex({
      name: 'mastra_om_lookupkey_generation_idx',
      table: tableName,
      columns: ['lookupKey', 'generationCount DESC'],
    });
  }

  override supportsRunFencing(): boolean {
    return true;
  }

  get #runFencesTable(): string {
    return getTableName({ indexName: TABLE_MEMORY_RUN_FENCES, schemaName: getSchemaName(this.schema) });
  }

  override async raiseRunFence(fence: RunFence): Promise<boolean> {
    try {
      return await inTransaction(this.pool, transaction => this.#raiseFence(transaction, fence));
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'RAISE_RUN_FENCE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runId: fence.runId },
        },
        error,
      );
    }
  }

  async #raiseFence(transaction: sql.Transaction, fence: RunFence): Promise<boolean> {
    const table = this.#runFencesTable;
    const result = await transaction
      .request()
      .input('runId', fence.runId)
      .query(`SELECT [generation], [ownerId] FROM ${table} WITH (UPDLOCK, HOLDLOCK) WHERE [runId] = @runId`);
    const row = result.recordset[0];
    if (!row) {
      await transaction
        .request()
        .input('runId', fence.runId)
        .input('generation', sql.BigInt, fence.generation)
        .input('ownerId', fence.ownerId)
        .query(`INSERT INTO ${table} ([runId], [generation], [ownerId]) VALUES (@runId, @generation, @ownerId)`);
      return true;
    }
    const generation = Number(row.generation);
    const raises = generation < fence.generation;
    const reaffirms = generation === fence.generation && String(row.ownerId) === fence.ownerId;
    if (!raises && !reaffirms) return false;
    // Every write un-retires the fence.
    await transaction
      .request()
      .input('runId', fence.runId)
      .input('generation', sql.BigInt, fence.generation)
      .input('ownerId', fence.ownerId)
      .query(
        `UPDATE ${table} SET [generation] = @generation, [ownerId] = @ownerId, [retiredAt] = NULL WHERE [runId] = @runId`,
      );
    return true;
  }

  override async retireRunFence(fence: RunFence): Promise<boolean> {
    try {
      const updated = await this.pool
        .request()
        .input('runId', fence.runId)
        .input('generation', sql.BigInt, fence.generation)
        .input('ownerId', fence.ownerId)
        .query(
          `UPDATE ${this.#runFencesTable} SET [retiredAt] = ${DB_NOW_MS}
           WHERE [runId] = @runId AND [generation] = @generation AND [ownerId] = @ownerId`,
        );
      return updated.rowsAffected[0] === 1;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'RETIRE_RUN_FENCE', 'FAILED'),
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
    return withRunFence(this.pool, this.#runFencesTable, resolveRunFence(this, fence), operation, write);
  }

  /** The fence check for a write that already runs in its own transaction. */
  async #assertFence(transaction: sql.Transaction, fence: RunFence | undefined, operation: string): Promise<void> {
    const resolved = resolveRunFence(this, fence);
    if (resolved) await assertRunFence(transaction, this.#runFencesTable, resolved, operation);
  }

  get #threadsTable(): string {
    return getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.schema) });
  }

  get #messagesTable(): string {
    return getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.schema) });
  }

  /**
   * Sets the threads' `updatedAt`, which also locks their rows until the transaction ends, and
   * returns the ids that have no thread. Every write to a thread's messages locks the thread before
   * any message row, so two writers of one thread cannot wait on each other's rows.
   */
  async #touchThreads(tx: sql.Transaction, threadIds: Set<string>): Promise<string[]> {
    const missing: string[] = [];
    for (const threadId of sortInLockOrder([...threadIds], id => id)) {
      const updated = await tx
        .request()
        .input('id', threadId)
        .input('updatedAt', sql.DateTime2, new Date())
        .query(`UPDATE ${this.#threadsTable} SET [updatedAt] = @updatedAt WHERE id = @id`);
      if (updated.rowsAffected[0] === 0) missing.push(threadId);
    }
    return missing;
  }

  /** The ids among `messages` that have a row. */
  async #storedMessageIds(tx: sql.Transaction, messages: { id: string }[]): Promise<Set<string>> {
    const stored = new Set<string>();
    for (let offset = 0; offset < messages.length; offset += MESSAGE_ID_BATCH_SIZE) {
      const batch = messages.slice(offset, offset + MESSAGE_ID_BATCH_SIZE);
      const request = tx.request();
      batch.forEach(({ id }, i) => request.input(`id${i}`, id));
      const { recordset } = await request.query(
        `SELECT [id] FROM ${this.#messagesTable} WHERE [id] IN (${batch.map((_, i) => `@id${i}`).join(', ')})`,
      );
      for (const row of recordset) stored.add(row.id);
    }
    return stored;
  }

  /**
   * Locks a thread row until the transaction ends. Shared locks let each other through and wait for
   * an exclusive one. An update lock would not do for the exclusive mode: it lets shared locks
   * through until the row is written.
   */
  async #lockThread(
    tx: sql.Transaction,
    threadId: string,
    mode: 'shared' | 'exclusive',
  ): Promise<{ resourceId: string; title: string; signalRunId: string | null } | undefined> {
    const { recordset } = await tx
      .request()
      .input('id', threadId)
      .query(
        `SELECT [resourceId], title, [signalRunId] FROM ${this.#threadsTable}
         WITH (${mode === 'shared' ? 'REPEATABLEREAD' : 'XLOCK'}, ROWLOCK) WHERE id = @id`,
      );
    return recordset[0];
  }

  /**
   * Returns default index definitions for the memory domain tables.
   * IMPORTANT: Uses seq_id DESC instead of createdAt DESC for MSSQL due to millisecond accuracy limitations
   */
  getDefaultIndexDefinitions(): CreateIndexOptions[] {
    const schemaPrefix = this.schema ? `${this.schema}_` : '';
    return [
      {
        name: `${schemaPrefix}mastra_threads_resourceid_seqid_idx`,
        table: TABLE_THREADS,
        columns: ['resourceId', 'seq_id DESC'],
      },
      {
        name: `${schemaPrefix}mastra_messages_thread_id_seqid_idx`,
        table: TABLE_MESSAGES,
        columns: ['thread_id', 'seq_id DESC'],
      },
    ];
  }

  /**
   * Creates default indexes for optimal query performance.
   */
  async createDefaultIndexes(): Promise<void> {
    if (this.skipDefaultIndexes) {
      return;
    }

    for (const indexDef of this.getDefaultIndexDefinitions()) {
      try {
        await this.db.createIndex(indexDef);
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
    if (!this.indexes || this.indexes.length === 0) {
      return;
    }

    for (const indexDef of this.indexes) {
      try {
        await this.db.createIndex(indexDef);
      } catch (error) {
        // Log but continue - indexes are performance optimizations
        this.logger?.warn?.(`Failed to create custom index ${indexDef.name}:`, error);
      }
    }
  }

  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const targets = resolveRetentionTargets({
      policies,
      descriptor: MemoryMSSQL.retentionTables,
      order: ['runFences'],
    });
    return executeRetentionPrune({
      domain: 'memory',
      targets,
      options,
      cutoffFor: (target, now) => retentionCutoffMs(target.policy, now),
      deleteBatch: (target, cutoff, limit) =>
        this.db.pruneBatch({ tableName: target.table as TABLE_NAMES, column: target.column, cutoff, limit }),
    });
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.db.clearTable({ tableName: TABLE_MESSAGES });
    await this.db.clearTable({ tableName: TABLE_THREADS });
    await this.db.clearTable({ tableName: TABLE_RESOURCES });
    await this.db.clearTable({ tableName: TABLE_MEMORY_RUN_FENCES as TABLE_NAMES });
    await this.db.clearTable({ tableName: TABLE_OBSERVATIONAL_MEMORY as TABLE_NAMES });
  }

  async getThreadById({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId?: string;
  }): Promise<StorageThreadType | null> {
    try {
      const sql = `SELECT 
        id,
        [resourceId],
        title,
        metadata,
        [createdAt],
        [updatedAt]
      FROM ${getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.schema) })}
      WHERE id = @threadId`;
      const request = this.pool.request();
      request.input('threadId', threadId);
      const resultSet = await request.query(sql);
      const thread = resultSet.recordset[0] || null;
      if (!thread || (resourceId !== undefined && thread.resourceId !== resourceId)) {
        return null;
      }
      return {
        ...thread,
        metadata: typeof thread.metadata === 'string' ? JSON.parse(thread.metadata) : thread.metadata,
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt,
      };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'GET_THREAD_BY_ID', 'FAILED'),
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

  public async listThreads(args: StorageListThreadsInput): Promise<StorageListThreadsOutput> {
    const { page = 0, perPage: perPageInput, orderBy, filter } = args;

    try {
      // Validate pagination input before normalization
      // This ensures page === 0 when perPageInput === false
      this.validatePaginationInput(page, perPageInput ?? 100);
    } catch (error) {
      throw new MastraError({
        id: createStorageErrorId('MSSQL', 'LIST_THREADS', 'INVALID_PAGE'),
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
        id: createStorageErrorId('MSSQL', 'LIST_THREADS', 'INVALID_METADATA_KEY'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: error instanceof Error ? error.message : 'Invalid metadata key',
        details: { metadataKeys: filter?.metadata ? Object.keys(filter.metadata).join(', ') : '' },
      });
    }

    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);
    const { field, direction } = this.parseOrderBy(orderBy);

    try {
      const tableName = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.schema) });
      const whereClauses: string[] = [];
      const params: Record<string, any> = {};

      // Add resourceId filter if provided
      if (filter?.resourceId) {
        whereClauses.push('[resourceId] = @resourceId');
        params.resourceId = filter.resourceId;
      }

      // Add metadata filters if provided (AND logic)
      // Keys are validated above to prevent SQL injection
      if (filter?.metadata && Object.keys(filter.metadata).length > 0) {
        let metadataIndex = 0;
        for (const [key, value] of Object.entries(filter.metadata)) {
          // Validate filter value type - only allow scalar types
          if (value !== null && typeof value === 'object') {
            throw new MastraError({
              id: createStorageErrorId('MSSQL', 'LIST_THREADS', 'INVALID_METADATA_VALUE'),
              domain: ErrorDomain.STORAGE,
              category: ErrorCategory.USER,
              text: `Metadata filter value for key "${key}" must be a scalar type (string, number, boolean, or null), got ${Array.isArray(value) ? 'array' : 'object'}`,
              details: { key, valueType: Array.isArray(value) ? 'array' : 'object' },
            });
          }

          // Handle null values specially: JSON_VALUE returns NULL for null values,
          // and NULL = NULL evaluates to NULL (not true) in SQL
          if (value === null) {
            whereClauses.push(`JSON_VALUE(metadata, '$.${key}') IS NULL`);
          } else {
            const paramName = `metadata${metadataIndex}`;
            whereClauses.push(`JSON_VALUE(metadata, '$.${key}') = @${paramName}`);
            // JSON_VALUE returns strings directly, numbers as strings, booleans as 'true'/'false'
            // Don't use JSON.stringify as it escapes quotes/backslashes which JSON_VALUE doesn't
            if (typeof value === 'string') {
              params[paramName] = value;
            } else if (typeof value === 'boolean') {
              params[paramName] = value ? 'true' : 'false';
            } else {
              params[paramName] = String(value);
            }
          }
          metadataIndex++;
        }
      }

      const whereClause = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
      const baseQuery = `FROM ${tableName} ${whereClause}`;

      const countQuery = `SELECT COUNT(*) as count ${baseQuery}`;
      const countRequest = this.pool.request();
      for (const [key, value] of Object.entries(params)) {
        countRequest.input(key, value);
      }
      const countResult = await countRequest.query(countQuery);
      const total = parseInt(countResult.recordset[0]?.count ?? '0', 10);

      if (total === 0) {
        return {
          threads: [],
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      const orderByField = field === 'createdAt' ? '[createdAt]' : '[updatedAt]';
      const dir = (direction || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
      const limitValue = perPageInput === false ? total : perPage;
      const dataQuery = `SELECT id, [resourceId], title, metadata, [createdAt], [updatedAt] ${baseQuery} ORDER BY ${orderByField} ${dir} OFFSET @offset ROWS FETCH NEXT @perPage ROWS ONLY`;
      const dataRequest = this.pool.request();

      for (const [key, value] of Object.entries(params)) {
        dataRequest.input(key, value);
      }
      dataRequest.input('offset', offset);

      if (limitValue > 2147483647) {
        dataRequest.input('perPage', sql.BigInt, limitValue);
      } else {
        dataRequest.input('perPage', limitValue);
      }

      const rowsResult = await dataRequest.query(dataQuery);
      const rows = rowsResult.recordset || [];
      const threads = rows.map(thread => ({
        ...thread,
        metadata: typeof thread.metadata === 'string' ? JSON.parse(thread.metadata) : thread.metadata,
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt,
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
          id: createStorageErrorId('MSSQL', 'LIST_THREADS', 'FAILED'),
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
      this.logger?.trackException?.(mastraError);
      throw mastraError;
    }
  }

  public async saveThread({
    thread,
    fence,
  }: {
    thread: StorageThreadType;
    fence?: RunFence;
  }): Promise<StorageThreadType> {
    assertNotQueueThreadId(thread.id, 'saveThread');
    try {
      const table = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.schema) });
      // The owner is compared exactly: the column's collation can ignore case, and SQL Server
      // ignores trailing spaces in any collation, hence the appended character.
      const mergeSql = `MERGE INTO ${table} WITH (HOLDLOCK) AS target
        USING (SELECT @id AS id) AS source
        ON (target.id = source.id)
        WHEN MATCHED AND target.[resourceId] + N'|' = (@resourceId + N'|') COLLATE ${EXACT_COLLATION} THEN
          UPDATE SET
            title = @title,
            metadata = @metadata,
            [updatedAt] = @updatedAt
        WHEN NOT MATCHED THEN
          INSERT (id, [resourceId], title, metadata, [createdAt], [updatedAt])
          VALUES (@id, @resourceId, @title, @metadata, @createdAt, @updatedAt)
        OUTPUT INSERTED.[createdAt];`;
      const metadata = thread.metadata ? JSON.stringify(thread.metadata) : null;
      // A re-save keeps the stored owner and createdAt. No row comes back when the id belongs to
      // another resource: refusing the save keeps the thread and its messages under one owner.
      const result = await this.#fenced(fence, 'saveThread', q => {
        const req = q.request();
        req.input('id', thread.id);
        req.input('resourceId', thread.resourceId);
        req.input('title', thread.title);
        if (metadata === null) {
          req.input('metadata', sql.NVarChar, null);
        } else {
          req.input('metadata', metadata);
        }
        req.input('createdAt', sql.DateTime2, thread.createdAt);
        req.input('updatedAt', sql.DateTime2, thread.updatedAt);
        return req.query(mergeSql);
      });
      const saved = result.recordset[0];
      if (!saved) {
        throw new MastraError({
          id: createStorageErrorId('MSSQL', 'SAVE_THREAD', 'RESOURCE_ID_MISMATCH'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          text: `Thread ${thread.id} already exists and belongs to a different resource. Use updateThreadResourceId to move a thread and its messages to another resource.`,
          details: { threadId: thread.id, resourceId: thread.resourceId },
        });
      }
      return { ...thread, createdAt: saved.createdAt };
    } catch (error) {
      if (error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'SAVE_THREAD', 'FAILED'),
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

  /**
   * Updates a thread's title and metadata, merging with existing metadata. Returns the updated thread.
   */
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
    const notFound = (text: string) =>
      new MastraError({
        id: createStorageErrorId('MSSQL', 'UPDATE_THREAD', 'NOT_FOUND'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text,
        details: {
          threadId: id,
          title: title ?? null,
        },
      });

    try {
      const table = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.schema) });
      // Read under UPDLOCK/HOLDLOCK in the same transaction as the write, so concurrent
      // metadata merges from other processes serialize instead of overwriting each other.
      const result = await inTransaction(this.pool, async tx => {
        await this.#assertFence(tx, fence, 'updateThread');
        const existing = await tx
          .request()
          .input('id', id)
          .query(`SELECT title, metadata FROM ${table} WITH (UPDLOCK, HOLDLOCK) WHERE id = @id`);
        const row = existing.recordset[0];
        if (!row) throw notFound(`Thread ${id} not found`);
        const storedMetadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
        const mergedMetadata = { ...storedMetadata, ...metadata };
        return tx
          .request()
          .input('id', id)
          .input('title', title ?? row.title)
          .input('metadata', JSON.stringify(mergedMetadata))
          .input('updatedAt', new Date()).query(`UPDATE ${table}
            SET title = @title,
                metadata = @metadata,
                [updatedAt] = @updatedAt
            OUTPUT INSERTED.id, INSERTED.[resourceId], INSERTED.title, INSERTED.metadata, INSERTED.[createdAt], INSERTED.[updatedAt]
            WHERE id = @id`);
      });
      const thread = result.recordset && result.recordset[0];
      if (!thread) throw notFound(`Thread ${id} not found after update`);
      return {
        ...thread,
        metadata: typeof thread.metadata === 'string' ? JSON.parse(thread.metadata) : thread.metadata,
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt,
      };
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      if (error instanceof MastraError && error.category === ErrorCategory.USER) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'UPDATE_THREAD', 'FAILED'),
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
      const table = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.schema) });
      return await inTransaction(this.pool, async tx => {
        await this.#assertFence(tx, fence, 'updateThreadMetadata');
        const existing = await tx
          .request()
          .input('id', id)
          .query(
            `SELECT id, [resourceId], title, metadata, [createdAt], [updatedAt] FROM ${table} WITH (UPDLOCK, HOLDLOCK) WHERE id = @id`,
          );
        const row = existing.recordset[0];
        if (!row || (resourceId !== undefined && row.resourceId !== resourceId)) return null;
        const thread: StorageThreadType = {
          ...row,
          metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata,
        };
        let metadata: Record<string, unknown> | undefined;
        try {
          metadata = update(thread);
        } catch (error) {
          callbackError.error = error;
          throw error;
        }
        if (!metadata) return thread;

        const merged = { ...thread.metadata, ...metadata };
        const updatedAt = new Date();
        await tx
          .request()
          .input('id', id)
          .input('metadata', JSON.stringify(merged))
          .input('updatedAt', sql.DateTime2, updatedAt)
          .query(`UPDATE ${table} SET metadata = @metadata, [updatedAt] = @updatedAt WHERE id = @id`);
        return { ...thread, metadata: merged, updatedAt };
      });
    } catch (error) {
      if (error === callbackError.error || error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'UPDATE_THREAD_METADATA', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: id },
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
      await inTransaction(this.pool, async tx => {
        await this.#lockThread(tx, threadId, 'exclusive');
        await tx
          .request()
          .input('threadId', threadId)
          .input('pending', pendingQueueThreadId(threadId))
          .input('taken', takenQueueThreadId(threadId))
          .input('queued', queuedQueueThreadId(threadId)).query(`
            DELETE FROM ${this.#messagesTable} WHERE [thread_id] IN (@threadId, @pending, @taken, @queued);
            DELETE FROM ${this.#threadsTable} WHERE id = @threadId;`);
      });
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'DELETE_THREAD', 'FAILED'),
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

  async updateThreadResourceId({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId: string;
  }): Promise<StorageThreadType> {
    const threadsTable = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.schema) });
    const messagesTable = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.schema) });

    try {
      return await inTransaction(this.pool, async tx => {
        // Lock the thread row (UPDLOCK/HOLDLOCK) for the duration of the transaction so concurrent
        // transfers of the same thread serialize here and cannot interleave the thread and message
        // updates, which would otherwise leave split ownership.
        const selectReq = tx.request();
        selectReq.input('threadId', threadId);
        const resultSet = await selectReq.query(
          `SELECT id, [resourceId], title, metadata, [createdAt], [updatedAt]
           FROM ${threadsTable} WITH (UPDLOCK, HOLDLOCK)
           WHERE id = @threadId`,
        );
        const row = resultSet.recordset[0];
        if (!row) {
          throw new Error(`Thread "${threadId}" not found`);
        }

        const normalized: StorageThreadType = {
          id: row.id,
          resourceId: row.resourceId,
          title: row.title,
          metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        };

        if (row.resourceId === resourceId) return normalized;

        const now = new Date();
        const updateThreadReq = tx.request();
        updateThreadReq.input('resourceId', resourceId);
        // Without a type the driver sends a DATETIME, which rounds the milliseconds.
        updateThreadReq.input('updatedAt', sql.DateTime2, now);
        updateThreadReq.input('threadId', threadId);
        await updateThreadReq.query(
          `UPDATE ${threadsTable} SET [resourceId] = @resourceId, [updatedAt] = @updatedAt WHERE id = @threadId`,
        );

        const updateMessagesReq = tx.request();
        updateMessagesReq.input('resourceId', resourceId);
        updateMessagesReq.input('threadId', threadId);
        await updateMessagesReq.query(
          `UPDATE ${messagesTable} SET [resourceId] = @resourceId WHERE [thread_id] = @threadId`,
        );

        return { ...normalized, resourceId, updatedAt: now };
      });
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'UPDATE_THREAD_RESOURCE_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId, resourceId },
        },
        error,
      );
    }
  }

  private _sortMessages(messages: MastraDBMessage[], field: string, direction: string): MastraDBMessage[] {
    const mult = direction === 'ASC' ? 1 : -1;
    return messages.sort((a, b) => {
      const aVal = field === 'createdAt' ? new Date(a.createdAt).getTime() : (a as any)[field];
      const bVal = field === 'createdAt' ? new Date(b.createdAt).getTime() : (b as any)[field];

      if (aVal == null || bVal == null) {
        return aVal == null && bVal == null ? a.id.localeCompare(b.id) : aVal == null ? 1 : -1;
      }

      const diff =
        (typeof aVal === 'number' && typeof bVal === 'number'
          ? aVal - bVal
          : String(aVal).localeCompare(String(bVal))) * mult;

      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    });
  }

  /**
   * Fetches the messages named by `include` together with their surrounding context.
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
  }) {
    if (!include || include.length === 0) return null;

    const unionQueries: string[] = [];
    const paramValues: any[] = [];
    let paramIdx = 1;
    const paramNames: string[] = [];
    const tableName = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.schema) });
    const resourceCondition = resourceId ? ` AND [resourceId] = @presource` : '';

    for (const inc of include) {
      const { id, withPreviousMessages = 0, withNextMessages = 0 } = inc;
      // Query by message ID directly - get the threadId from the message itself via subquery

      const pId = `@p${paramIdx}`;
      const pPrev = `@p${paramIdx + 1}`;
      const pNext = `@p${paramIdx + 2}`;

      unionQueries.push(
        `
          SELECT
            m.id, 
            m.content, 
            m.role, 
            m.type,
            m.[createdAt], 
            m.thread_id AS threadId,
            m.[resourceId],
            m.seq_id
          FROM (
            SELECT *, ROW_NUMBER() OVER (ORDER BY [createdAt] ASC) as row_num
            FROM ${tableName}
            WHERE [thread_id] = (SELECT thread_id FROM ${tableName} WHERE id = ${pId}${resourceCondition})${resourceCondition}
          ) AS m
          WHERE m.id = ${pId}
          OR EXISTS (
            SELECT 1
            FROM (
              SELECT *, ROW_NUMBER() OVER (ORDER BY [createdAt] ASC) as row_num
              FROM ${tableName}
              WHERE [thread_id] = (SELECT thread_id FROM ${tableName} WHERE id = ${pId}${resourceCondition})${resourceCondition}
            ) AS target
            WHERE target.id = ${pId}
            AND (
              -- Get previous messages (messages that come BEFORE the target)
              (m.row_num < target.row_num AND m.row_num >= target.row_num - ${pPrev})
              OR
              -- Get next messages (messages that come AFTER the target)
              (m.row_num > target.row_num AND m.row_num <= target.row_num + ${pNext})
            )
          )
        `,
      );

      paramValues.push(id, withPreviousMessages, withNextMessages);
      paramNames.push(`p${paramIdx}`, `p${paramIdx + 1}`, `p${paramIdx + 2}`);
      paramIdx += 3;
    }

    const finalQuery = `
      SELECT * FROM (
        ${unionQueries.join(' UNION ALL ')}
      ) AS union_result
      ORDER BY [seq_id] ASC
    `;

    const result = await retryWriteRace(() => {
      const req = this.pool.request();
      for (let i = 0; i < paramValues.length; ++i) {
        req.input(paramNames[i] as string, paramValues[i]);
      }
      if (resourceId) {
        req.input('presource', resourceId);
      }
      return req.query(finalQuery);
    });
    const includedRows = result.recordset || [];

    const seen = new Set<string>();
    const dedupedRows = includedRows.filter((row: any) => {
      if (seen.has(row.id)) return false;
      seen.add(row.id);
      return true;
    });

    return dedupedRows;
  }

  public async listMessagesById({ messageIds }: { messageIds: string[] }): Promise<{ messages: MastraDBMessage[] }> {
    if (messageIds.length === 0) return { messages: [] };

    const selectStatement = `SELECT seq_id, id, content, role, type, [createdAt], thread_id AS threadId, resourceId`;
    const orderByStatement = `ORDER BY [seq_id] DESC`;
    try {
      let rows: any[] = [];
      let query = `${selectStatement} FROM ${getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.schema) })} WHERE [id] IN (${messageIds.map((_, i) => `@id${i}`).join(', ')})`;
      query += ` ${orderByStatement}`;
      const result = await retryWriteRace(() => {
        const request = this.pool.request();
        messageIds.forEach((id, i) => request.input(`id${i}`, id));
        return request.query(query);
      });
      const remainingRows = result.recordset || [];
      rows.push(...remainingRows);
      rows.sort((a, b) => {
        const timeDiff = a.seq_id - b.seq_id;
        return timeDiff;
      });
      const messagesWithParsedContent = rows.map(row => {
        if (typeof row.content === 'string') {
          try {
            return { ...row, content: JSON.parse(row.content) };
          } catch {
            return row;
          }
        }
        return row;
      });
      const cleanMessages = messagesWithParsedContent.map(({ seq_id, ...rest }) => rest);
      const list = new MessageList().add(cleanMessages as (MastraMessageV1 | MastraDBMessage)[], 'memory');
      return { messages: list.get.all.db() };
    } catch (error) {
      const mastraError = new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'LIST_MESSAGES_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            messageIds: JSON.stringify(messageIds),
          },
        },
        error,
      );
      this.logger?.error?.(mastraError.toString());
      this.logger?.trackException?.(mastraError);
      throw mastraError;
    }
  }

  public async listMessages(args: StorageListMessagesInput): Promise<StorageListMessagesOutput> {
    const { threadId } = args;
    // Normalize threadId to array
    const threadIds = Array.isArray(threadId) ? threadId : [threadId];

    if (threadIds.length === 0 || threadIds.some(id => !id.trim())) {
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'LIST_MESSAGES', 'INVALID_THREAD_ID'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: Array.isArray(threadId) ? threadId.join(',') : threadId },
        },
        new Error('threadId must be a non-empty string or array of non-empty strings'),
      );
    }
    for (const id of threadIds) assertNotQueueThreadId(id, 'listMessages');
    return this.#queryMessages(args, threadIds);
  }

  /** Lists a resource's messages across all of its threads (used by resource-scoped observational memory). */
  public async listMessagesByResourceId(
    args: StorageListMessagesByResourceIdInput,
  ): Promise<StorageListMessagesOutput> {
    const { resourceId } = args;
    if (!resourceId || typeof resourceId !== 'string' || resourceId.trim().length === 0) {
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'LIST_MESSAGES', 'INVALID_QUERY'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { resourceId: resourceId ?? '' },
        },
        new Error('resourceId is required'),
      );
    }
    return this.#queryMessages(args, null);
  }

  /** One page of messages from `threadIds`, or from every thread of `resourceId` when `threadIds` is null. */
  async #queryMessages(
    args: Omit<StorageListMessagesInput, 'threadId'> & { threadId?: string | string[] },
    threadIds: string[] | null,
  ): Promise<StorageListMessagesOutput> {
    const { threadId, resourceId, include, filter, perPage: perPageInput, page = 0, orderBy } = args;
    const metadataFilter = validateStorageMetadataFilter(filter?.metadata);

    if (page < 0) {
      throw new MastraError({
        id: createStorageErrorId('MSSQL', 'LIST_MESSAGES', 'INVALID_PAGE'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: 'Page number must be non-negative',
        details: {
          threadId: Array.isArray(threadId) ? threadId.join(',') : (threadId ?? ''),
          page,
        },
      });
    }

    const perPage = normalizePerPage(perPageInput, 40);
    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);

    try {
      // Determine sort field and direction
      const { field, direction } = this.parseOrderBy(orderBy, 'ASC');
      const orderByStatement = `ORDER BY [${field}] ${direction}, [seq_id] ${direction}`;

      const tableName = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.schema) });
      const baseQuery = `SELECT seq_id, id, content, role, type, [createdAt], thread_id AS threadId, resourceId FROM ${tableName}`;

      const filters: Record<string, any> = {
        ...(threadIds ? { thread_id: threadIds.length === 1 ? threadIds[0] : { $in: threadIds } } : {}),
        ...(resourceId ? { resourceId } : {}),
        ...buildDateRangeFilter(filter?.dateRange, 'createdAt'),
      };

      const { sql: preparedWhereClause = '', params: whereParams } = prepareWhereClause(
        filters,
        TABLE_SCHEMAS[TABLE_MESSAGES],
      );
      const metadataWhere = buildMssqlMessageMetadataFilter(metadataFilter);
      const actualWhereClause = metadataWhere.clauses.length
        ? `${preparedWhereClause || ' WHERE 1 = 1'} AND ${metadataWhere.clauses.join(' AND ')}`
        : preparedWhereClause;
      const bindWhereParams = (req: sql.Request) => {
        Object.entries(whereParams).forEach(([paramName, paramValue]) => req.input(paramName, paramValue));
        bindMssqlMetadataParams(req, metadataWhere.params);
      };

      // When perPage is 0 with no includes, there's nothing to return.
      if (perPage === 0 && (!include || include.length === 0)) {
        return { messages: [], total: 0, page, perPage: perPageForResponse, hasMore: false };
      }

      // When perPage is 0, we only need included messages — skip COUNT and data queries
      if (perPage === 0 && include && include.length > 0) {
        const includeMessages = await this._getIncludedMessages({ include, resourceId });
        const messages = this._parseAndFormatMessages(includeMessages ?? [], 'v2') as MastraDBMessage[];
        return {
          messages: this._sortMessages(messages, field, direction),
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      // Get total count
      const countResult = await retryWriteRace(() => {
        const countRequest = this.pool.request();
        bindWhereParams(countRequest);
        return countRequest.query(`SELECT COUNT(*) as total FROM ${tableName}${actualWhereClause}`);
      });
      const total = parseInt(countResult.recordset[0]?.total, 10) || 0;

      const fetchBaseMessages = async (): Promise<any[]> => {
        const request = this.pool.request();
        bindWhereParams(request);

        if (perPageInput === false) {
          const result = await request.query(`${baseQuery}${actualWhereClause} ${orderByStatement}`);
          return result.recordset || [];
        }

        request.input('offset', offset);
        request.input('limit', perPage > 2147483647 ? sql.BigInt : sql.Int, perPage);
        const result = await request.query(
          `${baseQuery}${actualWhereClause} ${orderByStatement} OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`,
        );
        return result.recordset || [];
      };

      // Get paginated messages from the thread first (without excluding included ones)
      const baseRows = perPage === 0 ? [] : await retryWriteRace(fetchBaseMessages);
      const messages: any[] = [...baseRows];
      const primaryPageCount = messages.length;
      // The driver returns a BIGINT as a string.
      const seqById = new Map<string, number>();
      messages.forEach(msg => {
        if (msg.seq_id != null) seqById.set(msg.id, Number(msg.seq_id));
      });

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

      // Add included messages with context (if any), excluding duplicates
      if (include?.length) {
        const messageIds = new Set(messages.map(m => m.id));
        const includeMessages = await this._getIncludedMessages({ include, resourceId });
        includeMessages?.forEach(msg => {
          if (!messageIds.has(msg.id)) {
            messages.push(msg);
            messageIds.add(msg.id);
            if (msg.seq_id != null) seqById.set(msg.id, Number(msg.seq_id));
          }
        });
      }
      // Parse and format messages to V2
      const parsed = this._parseAndFormatMessages(messages, 'v2');
      const mult = direction === 'ASC' ? 1 : -1;

      const finalMessages = (parsed as MastraDBMessage[]).sort((a, b) => {
        const aVal = field === 'createdAt' ? new Date(a.createdAt).getTime() : (a as any)[field];
        const bVal = field === 'createdAt' ? new Date(b.createdAt).getTime() : (b as any)[field];

        if (aVal == null || bVal == null) {
          return aVal == null && bVal == null ? a.id.localeCompare(b.id) : aVal == null ? 1 : -1;
        }

        const diff =
          (typeof aVal === 'number' && typeof bVal === 'number'
            ? aVal - bVal
            : String(aVal).localeCompare(String(bVal))) * mult;

        if (diff !== 0) return diff;

        const seqA = seqById.get(a.id);
        const seqB = seqById.get(b.id);
        return seqA != null && seqB != null ? (seqA - seqB) * mult : a.id.localeCompare(b.id);
      });

      const threadIdSet = new Set(threadIds ?? []);
      const returnedThreadMessageCount = finalMessages.filter(m => m.threadId && threadIdSet.has(m.threadId)).length;
      const hasMore =
        metadataFilter || !threadIds
          ? perPageInput !== false && offset + primaryPageCount < total
          : perPageInput !== false && returnedThreadMessageCount < total && offset + perPage < total;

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
          id: createStorageErrorId('MSSQL', threadIds ? 'LIST_MESSAGES' : 'LIST_MESSAGES_BY_RESOURCE_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            threadId: Array.isArray(threadId) ? threadId.join(',') : (threadId ?? ''),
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

  async saveMessages({
    messages,
    fence,
  }: {
    messages: MastraDBMessage[];
    fence?: RunFence;
  }): Promise<{ messages: MastraDBMessage[] }> {
    if (messages.length === 0) return { messages: [] };
    for (const message of messages) assertNotQueueThreadId(message.threadId, 'saveMessages');
    const threadId = messages[0]?.threadId;
    if (!threadId) {
      throw new MastraError({
        id: createStorageErrorId('MSSQL', 'SAVE_MESSAGES', 'INVALID_THREAD_ID'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        text: `Thread ID is required`,
      });
    }
    try {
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
      const createdAtById = new Map<string, Date>();
      await inTransaction(this.pool, async transaction => {
        await this.#assertFence(transaction, fence, 'saveMessages');
        const missing = await this.#touchThreads(transaction, threadIds);
        if (missing.length > 0) {
          throw new MastraError({
            id: createStorageErrorId('MSSQL', 'SAVE_MESSAGES', 'THREAD_NOT_FOUND'),
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.THIRD_PARTY,
            text: `Thread ${missing[0]} not found`,
            details: { threadId: missing[0]! },
          });
        }
        // Stored rows in lock order, because a save can move rows out of a thread it does not lock.
        // New ones in the given order, since `seq_id` breaks ties between equal createdAt values.
        const stored = messages.length > 1 ? await this.#storedMessageIds(transaction, messages) : new Set<string>();
        const inSaveOrder = [
          ...sortInLockOrder(
            messages.filter(message => stored.has(message.id)),
            message => message.id,
          ),
          ...messages.filter(message => !stored.has(message.id)),
        ];
        for (const message of inSaveOrder) {
          const request = transaction.request();
          request.input('id', message.id);
          request.input('thread_id', message.threadId);
          request.input(
            'content',
            typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
          );
          request.input('createdAt', sql.DateTime2, message.createdAt);
          request.input('role', message.role);
          request.input('type', message.type || 'v2');
          request.input('resourceId', message.resourceId);
          request.input('pending', pendingQueueThreadId(message.threadId!));
          request.input('taken', takenQueueThreadId(message.threadId!));
          request.input('queued', queuedQueueThreadId(message.threadId!));
          // A queued signal saved under its own thread becomes a message that takes the saved
          // createdAt; any other existing row keeps its createdAt.
          const mergeSql = `MERGE INTO ${this.#messagesTable} AS target
            USING (SELECT @id AS id) AS src
            ON target.id = src.id
            WHEN MATCHED THEN UPDATE SET
              thread_id = @thread_id,
              content = @content,
              [createdAt] = CASE WHEN target.thread_id IN (@pending, @taken, @queued) THEN @createdAt ELSE target.[createdAt] END,
              role = @role,
              type = @type,
              resourceId = @resourceId
            WHEN NOT MATCHED THEN INSERT (id, thread_id, content, [createdAt], role, type, resourceId)
              VALUES (@id, @thread_id, @content, @createdAt, @role, @type, @resourceId)
            OUTPUT INSERTED.[createdAt];`;
          const { recordset } = await request.query(mergeSql);
          createdAtById.set(message.id, recordset[0].createdAt);
        }
      });
      const saved = messages.map(message => ({ ...message, createdAt: createdAtById.get(message.id)! }));
      const messagesWithParsedContent = saved.map(message => {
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
      if (error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'SAVE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId },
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
      content?: {
        metadata?: MastraMessageContentV2['metadata'];
        content?: MastraMessageContentV2['content'];
      };
    })[];
    fence?: RunFence;
  }): Promise<MastraDBMessage[]> {
    if (!messages || messages.length === 0) {
      return [];
    }
    for (const message of messages) assertNotQueueThreadId(message.threadId, 'updateMessages');

    const messageIds = messages.map(m => m.id);
    const idParams = messageIds.map((_, i) => `@id${i}`).join(', ');
    let selectQuery = `SELECT id, content, role, type, createdAt, thread_id AS threadId, resourceId FROM ${getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.schema) })}`;
    if (idParams.length > 0) {
      selectQuery += ` WHERE id IN (${idParams})`;
    } else {
      return [];
    }
    // A queued signal is not a message yet, so it counts as missing.
    const readMessages = () =>
      retryWriteRace(async () => {
        const selectReq = this.pool.request();
        messageIds.forEach((id, i) => selectReq.input(`id${i}`, id));
        return (await selectReq.query(selectQuery)).recordset.filter(row => !isQueueThreadId(row.threadId));
      });
    const existingMessagesDb = await readMessages();
    if (existingMessagesDb.length === 0) {
      return [];
    }

    const existingMessages: MastraDBMessage[] = sortInLockOrder(existingMessagesDb, row => row.id).map(msg => {
      if (typeof msg.content === 'string') {
        try {
          msg.content = JSON.parse(msg.content);
        } catch {}
      }
      return msg as MastraDBMessage;
    });

    const updates = existingMessages.flatMap(existingMessage => {
      const { id, ...fields } = messages.find(m => m.id === existingMessage.id) ?? { id: existingMessage.id };
      return Object.keys(fields).length > 0 ? [{ id, fields, existingMessage }] : [];
    });
    const threadIdsToUpdate = new Set(
      updates.flatMap(({ fields, existingMessage }) =>
        fields.threadId ? [existingMessage.threadId!, fields.threadId] : [existingMessage.threadId!],
      ),
    );

    try {
      await inTransaction(this.pool, async transaction => {
        await this.#assertFence(transaction, fence, 'updateMessages');
        await this.#touchThreads(transaction, threadIdsToUpdate);
        for (const { id, fields, existingMessage } of updates) {
          const setClauses: string[] = [];
          const req = transaction.request();
          req.input('id', id);
          const columnMapping: Record<string, string> = { threadId: 'thread_id' };
          const updatableFields = { ...fields };
          if (updatableFields.content) {
            const newContent = {
              ...existingMessage.content,
              ...updatableFields.content,
              ...(existingMessage.content?.metadata && updatableFields.content.metadata
                ? { metadata: { ...existingMessage.content.metadata, ...updatableFields.content.metadata } }
                : {}),
            };
            setClauses.push(`content = @content`);
            req.input('content', JSON.stringify(newContent));
            delete updatableFields.content;
          }
          for (const key in updatableFields) {
            if (Object.prototype.hasOwnProperty.call(updatableFields, key)) {
              const dbColumn = columnMapping[key] || key;
              setClauses.push(`[${dbColumn}] = @${dbColumn}`);
              req.input(dbColumn, updatableFields[key as keyof typeof updatableFields]);
            }
          }
          if (setClauses.length > 0) {
            await req.query(`UPDATE ${this.#messagesTable} SET ${setClauses.join(', ')} WHERE id = @id`);
          }
        }
      });
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'UPDATE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }

    return (await readMessages()).map(message => {
      if (typeof message.content === 'string') {
        try {
          message.content = JSON.parse(message.content);
        } catch {}
      }
      return message;
    });
  }

  async deleteMessages(messageIds: string[], options?: { fence?: RunFence }): Promise<void> {
    if (!messageIds || messageIds.length === 0) {
      return;
    }

    try {
      await inTransaction(this.pool, async transaction => {
        await this.#assertFence(transaction, options?.fence, 'deleteMessages');
        // One parameter per id rather than OPENJSON, so deleting messages also works on a database
        // with a compatibility level under 130.
        const forIds = async (ids: string[], statement: (list: string) => string) => {
          const rows: { id: string; thread_id: string }[] = [];
          for (let start = 0; start < ids.length; start += MESSAGE_ID_BATCH_SIZE) {
            const batch = ids.slice(start, start + MESSAGE_ID_BATCH_SIZE);
            const request = transaction.request();
            batch.forEach((id, i) => request.input(`id${i}`, id));
            const { recordset } = await request.query(statement(batch.map((_, i) => `@id${i}`).join(', ')));
            rows.push(...(recordset ?? []));
          }
          return rows;
        };
        const stored = await forIds(
          messageIds,
          list => `SELECT [id], [thread_id] FROM ${this.#messagesTable} WHERE [id] IN (${list})`,
        );
        // A queued signal is not a message; `cancelPendingSignals` removes a pending one.
        const messages = stored.filter(row => !isQueueThreadId(row.thread_id));
        if (messages.length === 0) return;

        await this.#touchThreads(transaction, new Set(messages.map(row => row.thread_id)));
        await forIds(
          messages.map(row => row.id),
          list => `DELETE FROM ${this.#messagesTable} WHERE [id] IN (${list})`,
        );
      });

      // TODO: Delete from vector store if semantic recall is enabled
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'DELETE_MESSAGES', 'FAILED'),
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
  // Lock order: run fences, then the thread row, then message rows. Sends with a run and claims hold
  // a shared lock on the thread row while they check its signal run and write; a close or a new
  // signal run holds it exclusively from before it reads any message row.
  // ============================================

  #signalError(operation: string, error: unknown, details: Record<string, string>): MastraError {
    return new MastraError(
      {
        id: createStorageErrorId('MSSQL', operation, 'FAILED'),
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
  #toSignalMessages(threadId: string, resourceId: string | undefined, rows: any[]): MastraDBMessage[] {
    return rows
      .map(row => {
        let content = row.content;
        try {
          content = JSON.parse(row.content);
        } catch {}
        return { ...row, content, threadId, ...(resourceId && { resourceId }) } as MastraDBMessage;
      })
      .sort((a, b) => {
        const byCreatedAt = a.createdAt.getTime() - b.createdAt.getTime();
        if (byCreatedAt !== 0) return byCreatedAt;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
  }

  /** Moves the signal rows under one reserved thread id to another. The caller holds the thread row. */
  async #moveSignals(tx: sql.Transaction, from: string, to: string): Promise<void> {
    await tx
      .request()
      .input('from', from)
      .input('to', to)
      .query(`UPDATE ${this.#messagesTable} SET [thread_id] = @to WHERE [thread_id] = @from`);
  }

  async #writeSignalRun(tx: sql.Transaction, threadId: string, runId: string | null): Promise<void> {
    await tx
      .request()
      .input('id', threadId)
      .input('runId', sql.NVarChar, runId)
      .query(`UPDATE ${this.#threadsTable} SET [signalRunId] = @runId WHERE id = @id`);
  }

  async setSignalRun({ threadId, runId }: { threadId: string; runId: string }): Promise<void> {
    assertNotQueueThreadId(threadId, 'setSignalRun');
    try {
      await inTransaction(this.pool, async tx => {
        const thread = await this.#lockThread(tx, threadId, 'exclusive');
        if (!thread || thread.signalRunId === runId) return;
        // The run the queued rows waited for is gone.
        await this.#moveSignals(tx, queuedQueueThreadId(threadId), pendingQueueThreadId(threadId));
        await this.#writeSignalRun(tx, threadId, runId);
      });
    } catch (error) {
      throw this.#signalError('SET_SIGNAL_RUN', error, { threadId, runId });
    }
  }

  async tryAdmitSignalRun(args: TryAdmitSignalRunArgs): Promise<TryAdmitSignalRunResult> {
    const { threadId, fence, predecessor } = args;
    assertNotQueueThreadId(threadId, 'tryAdmitSignalRun');
    if (predecessor?.fence.runId === fence.runId) {
      throw new MastraError({
        id: createStorageErrorId('MSSQL', 'TRY_ADMIT_SIGNAL_RUN', 'INVALID_PREDECESSOR'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: 'A run cannot be its own predecessor',
        details: { threadId, runId: fence.runId },
      });
    }
    try {
      return await inTransaction(this.pool, tx => this.#admitSignalRun(tx, args));
    } catch (error) {
      if (error instanceof SignalRunAdmissionRollback) return error.answer;
      if (error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw this.#signalError('TRY_ADMIT_SIGNAL_RUN', error, { threadId, runId: fence.runId });
    }
  }

  /** The steps of {@link tryAdmitSignalRun}. Once the predecessor's fence may be raised, a refusal must throw. */
  async #admitSignalRun(tx: sql.Transaction, args: TryAdmitSignalRunArgs): Promise<TryAdmitSignalRunResult> {
    const { threadId, resourceId, fence, predecessor, resume } = args;

    // Fences come before the thread, as in every fenced write, and in run id order, so two runs
    // replacing each other cannot deadlock.
    let predecessorRaised = false;
    for (const current of sortInLockOrder(predecessor ? [fence, predecessor.fence] : [fence], ({ runId }) => runId)) {
      if (current === fence) await this.#assertUnretiredFence(tx, fence);
      else predecessorRaised = await this.#raiseFence(tx, current);
    }
    const thread = await this.#lockThread(tx, threadId, 'exclusive');
    const threadNotFound = () =>
      new MastraError({
        id: createStorageErrorId('MSSQL', 'TRY_ADMIT_SIGNAL_RUN', 'THREAD_NOT_FOUND'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: `Thread ${threadId} not found for resource ${resourceId}`,
        details: { threadId, resourceId },
      });
    if (!thread) throw threadNotFound();

    // Before the resource check: a run may resume after its thread moved to another resource.
    const holder = thread.signalRunId;
    if (holder === fence.runId) throw new SignalRunAdmissionRollback({ acquired: true });
    if (thread.resourceId !== resourceId) throw threadNotFound();

    const canAdmit = predecessor ? predecessorRaised && holder === predecessor.fence.runId : holder === null;
    if (!canAdmit) throw new SignalRunAdmissionRollback({ acquired: false, holder });

    const pending = pendingQueueThreadId(threadId);
    const queued = queuedQueueThreadId(threadId);
    if (predecessor) {
      await this.#deleteTakenSignals(tx, threadId, predecessor.consumedIds);
      await this.#releaseSignals(tx, threadId);
    } else {
      await this.#moveSignals(tx, queued, pending);
    }
    await this.#writeSignalRun(tx, threadId, fence.runId);
    if (resume) await this.#moveSignals(tx, pending, queued);

    const inputIds = [...new Set(args.inputIds)];
    if (inputIds.length > 0) {
      const taken = await tx
        .request()
        .input('taken', takenQueueThreadId(threadId))
        .input('pending', pending)
        .input('queued', queued)
        .input('ids', JSON.stringify(inputIds))
        .query(
          `UPDATE ${this.#messagesTable} SET [thread_id] = @taken
           WHERE [thread_id] IN (@pending, @queued) AND [id] IN ${idsIn('ids')}`,
        );
      if ((taken.rowsAffected[0] ?? 0) < inputIds.length) {
        throw new SignalRunAdmissionRollback({ acquired: false, holder, inputGone: true });
      }
    }
    return { acquired: true };
  }

  async #assertUnretiredFence(tx: sql.Transaction, fence: RunFence): Promise<void> {
    await assertRunFence(tx, this.#runFencesTable, fence, 'tryAdmitSignalRun');
    // The check above keeps the row locked, so what it says holds until the transaction ends.
    const { recordset } = await tx
      .request()
      .input('runId', fence.runId)
      .query(`SELECT [retiredAt] FROM ${this.#runFencesTable} WHERE [runId] = @runId`);
    if (recordset[0]?.retiredAt !== null) throw new RunFenceConflictError(fence, 'tryAdmitSignalRun');
  }

  /** Checks the fence a run's claim or close carries: it must be the run's own, retired or not. */
  async #assertSignalFence(tx: sql.Transaction, fence: RunFence | undefined, runId: string, operation: string) {
    if (!fence) return;
    if (fence.runId !== runId) throw new RunFenceConflictError(fence, operation);
    await assertRunFence(tx, this.#runFencesTable, fence, operation);
  }

  async getSignalRun({ threadId }: { threadId: string }): Promise<string | null> {
    assertNotQueueThreadId(threadId, 'getSignalRun');
    try {
      const { recordset } = await this.pool
        .request()
        .input('id', threadId)
        .query(`SELECT [signalRunId] FROM ${this.#threadsTable} WHERE id = @id`);
      return recordset[0]?.signalRunId ?? null;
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

    // The row has no resource until the save moves it to its thread.
    // Two first sends of one id can both find no row; the loser's duplicate key makes it run again.
    const insert = (q: Queryable, asQueued = false) =>
      q
        .request()
        .input('id', message.id)
        .input('threadId', asQueued ? queuedQueueThreadId(threadId) : pendingQueueThreadId(threadId))
        .input('content', typeof message.content === 'string' ? message.content : JSON.stringify(message.content))
        .input('createdAt', sql.DateTime2, message.createdAt || new Date())
        .input('role', message.role)
        .input('type', message.type || 'v2')
        .query(
          `INSERT INTO ${this.#messagesTable} (id, thread_id, content, [createdAt], role, type)
           SELECT @id, @threadId, @content, @createdAt, @role, @type
           WHERE NOT EXISTS (SELECT 1 FROM ${this.#messagesTable} WHERE id = @id)`,
        );

    try {
      if (toRunId === undefined && !queued) {
        await retryWriteRace(() => insert(this.pool));
        return 'accepted';
      }
      return await inTransaction(this.pool, async tx => {
        const thread = await this.#lockThread(tx, threadId, 'shared');
        if (toRunId !== undefined) {
          if (!thread || thread.resourceId !== resourceId) return 'thread-not-found';
          if (thread.signalRunId !== toRunId) return 'run-closed';
        }
        await insert(tx, !!queued && !!thread?.signalRunId);
        return 'accepted';
      });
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
    try {
      const { resourceId, rows } = await inTransaction(this.pool, async tx => {
        await this.#assertSignalFence(tx, fence, runId, 'claimPendingSignals');
        const thread = await this.#lockThread(tx, threadId, 'shared');
        if (thread?.signalRunId !== runId) return { resourceId: undefined, rows: [] };

        const taken = takenQueueThreadId(threadId);
        await this.#moveSignals(tx, pendingQueueThreadId(threadId), taken);
        // Taken rows belong to the thread, so this includes those of a run that ended without its close.
        const { recordset } = await tx
          .request()
          .input('taken', taken)
          .query(`SELECT id, content, role, type, [createdAt] FROM ${this.#messagesTable} WHERE [thread_id] = @taken`);
        return { resourceId: thread.resourceId, rows: recordset };
      });
      const consumed = new Set(consumedIds);
      return this.#toSignalMessages(
        threadId,
        resourceId,
        rows.filter(row => !consumed.has(row.id)),
      );
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#signalError('CLAIM_PENDING_SIGNALS', error, { threadId, runId });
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
    try {
      await inTransaction(this.pool, async tx => {
        await this.#assertSignalFence(tx, fence, runId, 'closeSignalRun');
        const thread = await this.#lockThread(tx, threadId, 'exclusive');
        const isSignalRun = thread?.signalRunId === runId;
        // The run that replaced this one settled its rows, and a row still taken belongs to that run.
        // Without a fence, a late close still deletes what its run consumed.
        if (fence && !isSignalRun) return;
        await this.#deleteTakenSignals(tx, threadId, consumedIds);
        if (!isSignalRun) return;
        await this.#releaseSignals(tx, threadId);
        await this.#writeSignalRun(tx, threadId, null);
      });
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#signalError('CLOSE_SIGNAL_RUN', error, { threadId, runId });
    }
  }

  async #deleteTakenSignals(tx: sql.Transaction, threadId: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await tx
      .request()
      .input('taken', takenQueueThreadId(threadId))
      .input('ids', JSON.stringify(ids))
      .query(`DELETE FROM ${this.#messagesTable} WHERE [thread_id] = @taken AND [id] IN ${idsIn('ids')}`);
  }

  /** Makes the thread's taken and queued rows pending, for its next signal run. */
  async #releaseSignals(tx: sql.Transaction, threadId: string): Promise<void> {
    const pending = pendingQueueThreadId(threadId);
    await this.#moveSignals(tx, takenQueueThreadId(threadId), pending);
    await this.#moveSignals(tx, queuedQueueThreadId(threadId), pending);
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
    try {
      const deleted = await inTransaction(this.pool, async tx => {
        const thread = await this.#lockThread(tx, threadId, 'shared');
        if (forRunId !== undefined && thread?.signalRunId && thread.signalRunId !== forRunId) return [];
        const { recordset } = await tx
          .request()
          .input('pending', pendingQueueThreadId(threadId))
          .input('queued', queuedQueueThreadId(threadId))
          .input('ids', JSON.stringify(ids))
          .query(
            `DELETE FROM ${this.#messagesTable} OUTPUT DELETED.[id]
             WHERE [thread_id] IN (@pending, @queued) AND [id] IN ${idsIn('ids')}`,
          );
        return recordset;
      });
      const deletedIds = new Set(deleted.map(row => row.id));
      // In the order given; an id named twice was deleted once.
      return ids.filter(id => deletedIds.delete(id));
    } catch (error) {
      throw this.#signalError('CANCEL_PENDING_SIGNALS', error, { threadId });
    }
  }

  async listPendingSignals({ threadId }: { threadId: string }): Promise<MastraDBMessage[]> {
    assertNotQueueThreadId(threadId, 'listPendingSignals');
    try {
      return await inTransaction(this.pool, async tx => {
        // Keeps a close from moving rows between the two reserved ids while they are read.
        const thread = await this.#lockThread(tx, threadId, 'shared');
        const { recordset } = await tx
          .request()
          .input('pending', pendingQueueThreadId(threadId))
          .input('queued', queuedQueueThreadId(threadId))
          .query(
            `SELECT id, content, role, type, [createdAt] FROM ${this.#messagesTable}
             WHERE [thread_id] IN (@pending, @queued)`,
          );
        return this.#toSignalMessages(threadId, thread?.resourceId, recordset);
      });
    } catch (error) {
      throw this.#signalError('LIST_PENDING_SIGNALS', error, { threadId });
    }
  }

  override async copyThread(args: StorageCloneThreadInput): Promise<StorageCopyThreadOutput> {
    const { sourceThreadId, newThreadId = crypto.randomUUID(), resourceId, title, metadata, options } = args;
    assertNotQueueThreadId(newThreadId, 'copyThread');

    const userError = (reason: string, text: string) =>
      new MastraError({
        id: createStorageErrorId('MSSQL', 'CLONE_THREAD', reason),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text,
        details: { sourceThreadId, newThreadId },
      });

    try {
      return await inTransaction(this.pool, async tx => {
        // Holds off writers of the source's messages until the copy is done.
        const sourceThread = await this.#lockThread(tx, sourceThreadId, 'shared');
        if (!sourceThread) throw userError('SOURCE_NOT_FOUND', `Source thread with id ${sourceThreadId} not found`);
        if (await this.#lockThread(tx, newThreadId, 'shared')) {
          throw userError('THREAD_EXISTS', `Thread with id ${newThreadId} already exists`);
        }

        const { startDate, endDate, messageIds } = options?.messageFilter ?? {};
        const select = tx.request().input('sourceThreadId', sourceThreadId);
        const conditions = ['[thread_id] = @sourceThreadId'];
        if (startDate) {
          select.input('startDate', sql.DateTime2, startDate);
          conditions.push('[createdAt] >= @startDate');
        }
        if (endDate) {
          select.input('endDate', sql.DateTime2, endDate);
          conditions.push('[createdAt] <= @endDate');
        }
        if (messageIds?.length) {
          select.input('messageIds', JSON.stringify(messageIds));
          conditions.push(`[id] IN ${idsIn('messageIds')}`);
        }
        const { recordset } = await select.query(
          `SELECT [id] FROM ${this.#messagesTable} WHERE ${conditions.join(' AND ')} ORDER BY [createdAt], [seq_id]`,
        );
        const limit = options?.messageLimit;
        const copies = recordset
          .slice(limit && limit > 0 ? -limit : 0)
          .map((row, position) => ({ sourceId: row.id as string, id: crypto.randomUUID() as string, position }));

        const now = new Date();
        const lastMessageId = copies.at(-1)?.sourceId;
        const clone: ThreadCloneMetadata = { sourceThreadId, clonedAt: now, ...(lastMessageId && { lastMessageId }) };
        const thread: StorageThreadType = {
          id: newThreadId,
          resourceId: resourceId || sourceThread.resourceId,
          title: title || (sourceThread.title ? `Clone of ${sourceThread.title}` : ''),
          metadata: { ...metadata, clone },
          createdAt: now,
          updatedAt: now,
        };
        await this.db.insert({ tableName: TABLE_THREADS, record: thread, transaction: tx });

        // The messages are copied inside the database, in the source's order: `seq_id` breaks ties.
        const copied = await tx
          .request()
          .input('copies', JSON.stringify(copies))
          .input('threadId', thread.id)
          .input('resourceId', thread.resourceId)
          .input('sourceThreadId', sourceThreadId)
          .query(
            `INSERT INTO ${this.#messagesTable} (id, thread_id, content, [createdAt], role, type, [resourceId])
             SELECT c.[id], @threadId, m.content, m.[createdAt], m.role, m.type, @resourceId
             FROM OPENJSON(@copies) WITH ([sourceId] NVARCHAR(255), [id] NVARCHAR(255), [position] INT) c
             JOIN ${this.#messagesTable} m ON m.id = c.[sourceId] COLLATE DATABASE_DEFAULT AND m.thread_id = @sourceThreadId
             ORDER BY c.[position]`,
          );
        if (copied.rowsAffected[0] !== copies.length) {
          throw new Error(`Failed to copy messages: expected ${copies.length} but got ${copied.rowsAffected[0]}`);
        }
        return { thread, messageIdMap: Object.fromEntries(copies.map(copy => [copy.sourceId, copy.id])) };
      });
    } catch (error) {
      if (error instanceof MastraError && error.category === ErrorCategory.USER) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'CLONE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { sourceThreadId, newThreadId },
        },
        error,
      );
    }
  }

  async getResourceById({ resourceId }: { resourceId: string }): Promise<StorageResourceType | null> {
    const tableName = getTableName({ indexName: TABLE_RESOURCES, schemaName: getSchemaName(this.schema) });
    try {
      const req = this.pool.request();
      req.input('resourceId', resourceId);
      const result = (await req.query(`SELECT * FROM ${tableName} WHERE id = @resourceId`)).recordset[0];

      if (!result) {
        return null;
      }

      return {
        id: result.id,
        createdAt: result.createdAt,
        updatedAt: result.updatedAt,
        workingMemory: result.workingMemory,
        metadata: typeof result.metadata === 'string' ? JSON.parse(result.metadata) : result.metadata,
      };
    } catch (error) {
      const mastraError = new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'GET_RESOURCE_BY_ID', 'FAILED'),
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

  async saveResource({ resource }: { resource: StorageResourceType }): Promise<StorageResourceType> {
    await this.db.insert({
      tableName: TABLE_RESOURCES,
      record: {
        ...resource,
        metadata: resource.metadata,
      },
    });

    return resource;
  }

  override async mergeResourceWorkingMemory({
    resourceId,
    merge,
  }: {
    resourceId: string;
    merge: (existing: string | undefined) => string;
  }): Promise<StorageResourceType> {
    const tableName = getTableName({ indexName: TABLE_RESOURCES, schemaName: getSchemaName(this.schema) });
    const callbackError: { error?: unknown } = {};
    try {
      return await inTransaction(this.pool, async tx => {
        await this.#assertFence(tx, undefined, 'mergeResourceWorkingMemory');
        // HOLDLOCK also locks the place of a missing row, so racing first merges run one after the other.
        const { recordset } = await tx
          .request()
          .input('id', resourceId)
          .query(`SELECT * FROM ${tableName} WITH (UPDLOCK, HOLDLOCK) WHERE id = @id`);
        const now = new Date();
        const row = recordset[0];
        const existing: StorageResourceType = row
          ? {
              id: row.id,
              createdAt: row.createdAt,
              updatedAt: row.updatedAt,
              workingMemory: row.workingMemory,
              metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata,
            }
          : { id: resourceId, metadata: {}, createdAt: now, updatedAt: now };

        let workingMemory: string;
        try {
          workingMemory = merge(existing.workingMemory ?? undefined);
        } catch (error) {
          callbackError.error = error;
          throw error;
        }

        const merged = { ...existing, workingMemory, updatedAt: now };
        if (!row) {
          await this.db.insert({ tableName: TABLE_RESOURCES, record: merged, transaction: tx });
          return merged;
        }
        await tx
          .request()
          .input('id', resourceId)
          .input('workingMemory', workingMemory)
          .input('updatedAt', sql.DateTime2, now)
          .query(`UPDATE ${tableName} SET workingMemory = @workingMemory, [updatedAt] = @updatedAt WHERE id = @id`);
        return merged;
      });
    } catch (error) {
      if (error === callbackError.error || error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'MERGE_RESOURCE_WORKING_MEMORY', 'FAILED'),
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
      const existingResource = await this.getResourceById({ resourceId });

      if (!existingResource) {
        const newResource: StorageResourceType = {
          id: resourceId,
          workingMemory,
          metadata: metadata || {},
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        try {
          await this.#fenced(fence, 'updateResource', q =>
            this.db.insert({ tableName: TABLE_RESOURCES, record: newResource, transaction: q }),
          );
        } catch (error) {
          // Another process created the resource after the read above.
          if (isDuplicateKeyError(error)) return this.updateResource({ resourceId, workingMemory, metadata, fence });
          throw error;
        }
        return newResource;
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

      const tableName = getTableName({ indexName: TABLE_RESOURCES, schemaName: getSchemaName(this.schema) });
      await this.#fenced(fence, 'updateResource', q => {
        const updates: string[] = [];
        const req = q.request();

        if (workingMemory !== undefined) {
          updates.push('workingMemory = @workingMemory');
          req.input('workingMemory', workingMemory);
        }

        if (metadata) {
          updates.push('metadata = @metadata');
          req.input('metadata', JSON.stringify(updatedResource.metadata));
        }

        updates.push('updatedAt = @updatedAt');
        req.input('updatedAt', updatedResource.updatedAt.toISOString());

        req.input('id', resourceId);

        return req.query(`UPDATE ${tableName} SET ${updates.join(', ')} WHERE id = @id`);
      });

      return updatedResource;
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      const mastraError = new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'UPDATE_RESOURCE', 'FAILED'),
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
  // Observational Memory
  // ============================================

  override getObservationalMemory(
    threadId: string | null,
    resourceId: string,
  ): Promise<ObservationalMemoryRecord | null> {
    return this.#om.getObservationalMemory(threadId, resourceId);
  }

  override getObservationalMemoryHistory(
    threadId: string | null,
    resourceId: string,
    limit?: number,
    options?: ObservationalMemoryHistoryOptions,
  ): Promise<ObservationalMemoryRecord[]> {
    return this.#om.getObservationalMemoryHistory(threadId, resourceId, limit, options);
  }

  override initializeObservationalMemory(input: CreateObservationalMemoryInput): Promise<ObservationalMemoryRecord> {
    return this.#om.initializeObservationalMemory(input);
  }

  override updateActiveObservations(input: UpdateActiveObservationsInput): Promise<void> {
    return this.#om.updateActiveObservations(input);
  }

  override commitActiveObservations(input: UpdateActiveObservationsInput): Promise<UpdateActiveObservationsResult> {
    return this.#om.commitActiveObservations(input);
  }

  override updateBufferedObservations(input: UpdateBufferedObservationsInput): Promise<void> {
    return this.#om.updateBufferedObservations(input);
  }

  override appendBufferedObservations(
    input: UpdateBufferedObservationsInput,
  ): Promise<UpdateBufferedObservationsResult> {
    return this.#om.appendBufferedObservations(input);
  }

  override swapBufferedToActive(input: SwapBufferedToActiveInput): Promise<SwapBufferedToActiveResult> {
    return this.#om.swapBufferedToActive(input);
  }

  override createReflectionGeneration(input: CreateReflectionGenerationInput): Promise<ObservationalMemoryRecord> {
    return this.#om.createReflectionGeneration(input);
  }

  override updateBufferedReflection(input: UpdateBufferedReflectionInput): Promise<void> {
    return this.#om.updateBufferedReflection(input);
  }

  override swapBufferedReflectionToActive(
    input: SwapBufferedReflectionToActiveInput,
  ): Promise<ObservationalMemoryRecord> {
    return this.#om.swapBufferedReflectionToActive(input);
  }

  override setReflectingFlag(id: string, isReflecting: boolean): Promise<void> {
    return this.#om.setReflectingFlag(id, isReflecting);
  }

  override setObservingFlag(id: string, isObserving: boolean): Promise<void> {
    return this.#om.setObservingFlag(id, isObserving);
  }

  override setBufferingObservationFlag(id: string, isBuffering: boolean, lastBufferedAtTokens?: number): Promise<void> {
    return this.#om.setBufferingObservationFlag(id, isBuffering, lastBufferedAtTokens);
  }

  override setBufferingReflectionFlag(id: string, isBuffering: boolean): Promise<void> {
    return this.#om.setBufferingReflectionFlag(id, isBuffering);
  }

  override clearObservationalMemory(threadId: string | null, resourceId: string): Promise<void> {
    return this.#om.clearObservationalMemory(threadId, resourceId);
  }

  override setPendingMessageTokens(id: string, tokenCount: number): Promise<void> {
    return this.#om.setPendingMessageTokens(id, tokenCount);
  }

  override insertObservationalMemoryRecord(record: ObservationalMemoryRecord): Promise<void> {
    return this.#om.insertObservationalMemoryRecord(record);
  }

  override updateObservationalMemoryConfig(input: UpdateObservationalMemoryConfigInput): Promise<void> {
    return this.#om.updateObservationalMemoryConfig(input, (target, source) => this.deepMergeConfig(target, source));
  }
}
