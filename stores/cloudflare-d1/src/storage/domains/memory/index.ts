import { MessageList } from '@mastra/core/agent';
import type { MastraMessageContentV2 } from '@mastra/core/agent';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { MastraMessageV1, MastraDBMessage, StorageThreadType } from '@mastra/core/memory';
import {
  assertNotQueueThreadId,
  createStorageErrorId,
  ensureDate,
  isQueueThreadId,
  isRunFenceConflictError,
  MemoryStorage,
  pendingQueueThreadId,
  queuedQueueThreadId,
  resolveRunFence,
  RunFenceConflictError,
  RUN_FENCING_TABLE_SCHEMAS,
  serializeDate,
  takenQueueThreadId,
  TABLE_MEMORY_RUN_FENCES,
  TABLE_MESSAGES,
  TABLE_THREADS,
  TABLE_RESOURCES,
  TABLE_SCHEMAS,
  normalizePerPage,
  calculatePagination,
  validateStorageMetadataFilter,
  executeRetentionPrune,
  resolveRetentionTargets,
  retentionCutoffMs,
} from '@mastra/core/storage';
import type {
  PendingSignalEnqueueResult,
  RunFence,
  StorageCloneThreadInput,
  StorageCopyThreadOutput,
  StorageResourceType,
  StorageListMessagesByResourceIdInput,
  StorageListMessagesInput,
  StorageListMessagesOutput,
  StorageMetadataFilter,
  StorageMetadataFilterValue,
  StorageListThreadsInput,
  StorageListThreadsOutput,
  TABLE_NAMES,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
  TryAdmitSignalRunArgs,
  TryAdmitSignalRunResult,
} from '@mastra/core/storage';
import { D1DB, resolveD1Config } from '../../db';
import type { D1DomainConfig } from '../../db';
import { assertRunFence, DB_NOW_MS, executeAllFenced, executeFenced, runFenceGuard } from '../../db/run-fencing';
import type { RunFenceCheck } from '../../db/run-fencing';
import { createSqlBuilder } from '../../sql-builder';
import {
  MemoryTransactions,
  NOT_A_SIGNAL,
  savedCreatedAt,
  SIGNAL_THREAD_COLUMNS,
  toResource,
} from '../../transactions/memory';
import type { Row, Statement, TransactionBody } from '../../transactions/plan';
import { write } from '../../transactions/plan';
import { deserializeValue, inJsonArray, isArrayOfRecords } from '../utils';

// SQLite's BINARY collation compares UTF-8 bytes, not locale or UTF-16 order.
const encoder = new TextEncoder();
function compareIds(left: string, right: string) {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  for (const [i, byte] of a.entries()) {
    const other = b[i];
    if (other === undefined) return 1;
    if (byte !== other) return byte - other;
  }
  return a.length - b.length;
}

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

export class MemoryStorageD1 extends MemoryStorage {
  /**
   * Tables `prune()` can clean up. Run fences anchor on `retiredAt` (epoch ms), which stays unset until the
   * execution holding the fence settles, so a running execution's fence is
   * never pruned.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    runFences: { table: TABLE_MEMORY_RUN_FENCES, column: 'retiredAt', indexed: false, anchorType: 'epoch-ms' },
  };

  override readonly supportsPartialThreadUpdate = true;
  /** These need writes that are all or nothing, which only the Workers binding provides. */
  override readonly supportsAtomicWorkingMemoryMerge: boolean;
  override readonly supportsPendingSignals: boolean;
  /** Core looks for the method itself, so it is only set when it works. */
  override tryAdmitSignalRun?: (args: TryAdmitSignalRunArgs) => Promise<TryAdmitSignalRunResult>;
  #db: D1DB;
  #transactions: MemoryTransactions;

  constructor(config: D1DomainConfig) {
    super();
    this.#db = new D1DB(resolveD1Config(config));
    this.#transactions = new MemoryTransactions('CLOUDFLARE_D1', {
      threads: this.#db.getTableName(TABLE_THREADS),
      messages: this.#db.getTableName(TABLE_MESSAGES),
      resources: this.#db.getTableName(TABLE_RESOURCES),
      fences: this.#fencesTable,
    });
    this.supportsAtomicWorkingMemoryMerge = this.#db.atomic;
    this.supportsPendingSignals = this.#db.atomic;
    if (this.#db.atomic) this.tryAdmitSignalRun = args => this.#admitSignalRun(args);
  }

  async init(): Promise<void> {
    await this.#db.createTable({ tableName: TABLE_THREADS, schema: TABLE_SCHEMAS[TABLE_THREADS] });
    await this.#db.createTable({ tableName: TABLE_MESSAGES, schema: TABLE_SCHEMAS[TABLE_MESSAGES] });
    await this.#db.createTable({ tableName: TABLE_RESOURCES, schema: TABLE_SCHEMAS[TABLE_RESOURCES] });
    // Add resourceId column for backwards compatibility
    await this.#db.alterTable({
      tableName: TABLE_MESSAGES,
      schema: TABLE_SCHEMAS[TABLE_MESSAGES],
      ifNotExists: ['resourceId'],
    });
    await this.#db.createTable({
      tableName: TABLE_MEMORY_RUN_FENCES as TABLE_NAMES,
      schema: RUN_FENCING_TABLE_SCHEMAS[TABLE_MEMORY_RUN_FENCES],
    });
    await this.#db.alterTable({
      tableName: TABLE_THREADS,
      schema: { ...TABLE_SCHEMAS[TABLE_THREADS], ...SIGNAL_THREAD_COLUMNS },
      ifNotExists: Object.keys(SIGNAL_THREAD_COLUMNS),
    });
    const messages = this.#db.getTableName(TABLE_MESSAGES);
    const index = `${messages}_thread_createdat_id_idx`;
    try {
      await this.#db.executeQuery({
        sql: `CREATE INDEX IF NOT EXISTS ${index} ON ${messages} (thread_id, createdAt, id)`,
      });
    } catch (error) {
      this.logger?.warn?.(
        `Failed to create index ${index}. Message lookups will read more rows until it exists.`,
        error,
      );
      return;
    }

    // With both indexes SQLite can pick the shorter one and sort the whole thread.
    // Match only our exact definitions: SQLite omits IF NOT EXISTS in sqlite_master.
    const previous = `${messages}_thread_createdat_idx`;
    try {
      const definitions = await this.#db.executeQuery({
        sql: `SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name IN (?, ?)`,
        params: [messages, previous, index],
      });
      if (!isArrayOfRecords(definitions)) return;
      const statements = definitions.map(row => row.sql);
      if (
        statements.includes(`CREATE INDEX ${previous} ON ${messages} (thread_id, createdAt)`) &&
        statements.includes(`CREATE INDEX ${index} ON ${messages} (thread_id, createdAt, id)`)
      ) {
        await this.#db.executeQuery({ sql: `DROP INDEX IF EXISTS ${previous}` });
      }
    } catch (error) {
      this.logger?.warn?.(`Could not retire index ${previous}. Message pages may read more rows.`, error);
    }
  }

  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const targets = resolveRetentionTargets({
      policies,
      descriptor: MemoryStorageD1.retentionTables,
      order: ['runFences'],
    });
    return executeRetentionPrune({
      domain: 'memory',
      targets,
      options,
      cutoffFor: (target, now) => retentionCutoffMs(target.policy, now),
      deleteBatch: (_target, cutoff, limit) =>
        this.#db.pruneRunRows({
          tableName: TABLE_MEMORY_RUN_FENCES as TABLE_NAMES,
          column: 'retiredAt',
          cutoff: Number(cutoff),
          limit,
        }),
    });
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.clearTable({ tableName: TABLE_MESSAGES });
    await this.#db.clearTable({ tableName: TABLE_THREADS });
    await this.#db.clearTable({ tableName: TABLE_RESOURCES });
    await this.#db.clearTable({ tableName: TABLE_MEMORY_RUN_FENCES as TABLE_NAMES });
  }

  override supportsRunFencing(): boolean {
    return true;
  }

  get #fencesTable(): string {
    return this.#db.getTableName(TABLE_MEMORY_RUN_FENCES as TABLE_NAMES);
  }

  override async raiseRunFence(fence: RunFence): Promise<boolean> {
    const table = this.#fencesTable;
    try {
      // One statement, so no other raise lands between judging the current fence and replacing it.
      // Re-raising the current fence writes the same row back and still counts as raised.
      // Every write un-retires the fence, so a reused run's fence isn't pruned mid-run.
      const rows = (await this.#db.executeQuery({
        sql: `INSERT INTO ${table} (runId, generation, ownerId) VALUES (?, ?, ?)
          ON CONFLICT(runId) DO UPDATE SET generation = excluded.generation, ownerId = excluded.ownerId, retiredAt = NULL
          WHERE excluded.generation > ${table}.generation
            OR (excluded.generation = ${table}.generation AND excluded.ownerId = ${table}.ownerId)
          RETURNING runId`,
        params: [fence.runId, fence.generation, fence.ownerId],
      })) as Record<string, unknown>[];
      return rows.length > 0;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'RAISE_RUN_FENCE', 'FAILED'),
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
      const rows = (await this.#db.executeQuery({
        sql: `UPDATE ${this.#fencesTable} SET retiredAt = ${DB_NOW_MS}
          WHERE runId = ? AND generation = ? AND ownerId = ?
          RETURNING runId`,
        params: [fence.runId, fence.generation, fence.ownerId],
      })) as Record<string, unknown>[];
      return rows.length > 0;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'RETIRE_RUN_FENCE', 'FAILED'),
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
    return resolved && { claimsTable: this.#fencesTable, fence: resolved, operation };
  }

  /**
   * Runs a transaction body, wrapping what storage throws. `callerError` tells the error of a callback the body ran,
   * which reaches the caller as it is.
   */
  async #transact<T>(
    operation: string,
    check: RunFenceCheck | undefined,
    details: Record<string, string>,
    body: () => TransactionBody<T>,
    callerError?: { thrown?: unknown },
  ): Promise<T> {
    try {
      return await this.#db.transact(check, body);
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      if (error instanceof MastraError && error.category === ErrorCategory.USER) throw error;
      if (callerError && 'thrown' in callerError && error === callerError.thrown) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', operation, 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details,
        },
        error,
      );
    }
  }

  async getResourceById({ resourceId }: { resourceId: string }): Promise<StorageResourceType | null> {
    // Not `load()`, which parses text that looks like JSON: working memory is text, and often holds a JSON document.
    const row = (await this.#db.executeQuery({
      sql: `SELECT * FROM ${this.#db.getTableName(TABLE_RESOURCES)} WHERE id = ?`,
      params: [resourceId],
      first: true,
    })) as Row | null;

    if (!row) return null;

    try {
      return toResource(row);
    } catch (error) {
      const mastraError = new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'GET_RESOURCE_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Error processing resource ${resourceId}: ${error instanceof Error ? error.message : String(error)}`,
          details: { resourceId },
        },
        error,
      );
      this.logger?.error(mastraError.toString());
      this.logger?.trackException(mastraError);
      return null;
    }
  }

  async saveResource({ resource }: { resource: StorageResourceType }): Promise<StorageResourceType> {
    await this.#insertResource(resource, undefined);
    return resource;
  }

  /** `overwritten` columns replace those of a stored resource. Returns whether a row was written. */
  async #insertResource(
    resource: StorageResourceType,
    check: RunFenceCheck | undefined,
    overwritten = ['workingMemory', 'metadata', 'createdAt', 'updatedAt'],
  ): Promise<boolean> {
    const fullTableName = this.#db.getTableName(TABLE_RESOURCES);

    // Prepare the record for SQL insertion
    const resourceToSave = {
      id: resource.id,
      workingMemory: resource.workingMemory,
      metadata: resource.metadata ? JSON.stringify(resource.metadata) : null,
      createdAt: resource.createdAt,
      updatedAt: resource.updatedAt,
    };

    // Process record for SQL insertion
    const processedRecord = await this.#db.processRecord(resourceToSave);

    const columns = Object.keys(processedRecord);
    const values = Object.values(processedRecord);

    const updateMap = Object.fromEntries(overwritten.map(column => [column, `excluded.${column}`]));

    // Use the new insert method with ON CONFLICT
    const query = createSqlBuilder().insert(fullTableName, columns, values, ['id'], updateMap, runFenceGuard(check));

    try {
      return await executeFenced(this.#db, check, query.build());
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'SAVE_RESOURCE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Failed to save resource to ${fullTableName}: ${error instanceof Error ? error.message : String(error)}`,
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
    if (!this.#db.atomic) return super.mergeResourceWorkingMemory({ resourceId, merge });
    const callerError: { thrown?: unknown } = {};
    return this.#transact(
      'MERGE_RESOURCE_WORKING_MEMORY',
      this.#runFenceCheck(undefined, 'mergeResourceWorkingMemory'),
      { resourceId },
      () => this.#transactions.mergeWorkingMemory(resourceId, rethrowing(callerError, merge)),
      callerError,
    );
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
    let existingResource = await this.getResourceById({ resourceId });

    // Only what the caller gave: another write can land after the read above.
    const columns = ['updatedAt'];
    if (workingMemory !== undefined) columns.push('workingMemory');
    if (metadata !== undefined) columns.push('metadata');

    if (!existingResource) {
      // Create new resource if it doesn't exist
      const newResource: StorageResourceType = {
        id: resourceId,
        workingMemory,
        metadata: metadata || {},
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      if (await this.#insertResource(newResource, check, [])) return newResource;
      // Another process created the resource after the read above.
      existingResource = await this.getResourceById({ resourceId });
      if (!existingResource) {
        throw new MastraError({
          id: createStorageErrorId('CLOUDFLARE_D1', 'UPDATE_RESOURCE', 'UNREADABLE'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Resource ${resourceId} is stored but could not be read`,
          details: { resourceId },
        });
      }
    }

    const updatedAt = new Date();
    const updatedResource = {
      ...existingResource,
      workingMemory: workingMemory !== undefined ? workingMemory : existingResource.workingMemory,
      metadata: {
        ...existingResource.metadata,
        ...metadata,
      },
      updatedAt,
    };

    const fullTableName = this.#db.getTableName(TABLE_RESOURCES);

    const values = [updatedAt.toISOString()];
    if (workingMemory !== undefined) values.push(workingMemory);
    if (metadata !== undefined) values.push(JSON.stringify(updatedResource.metadata));

    const query = createSqlBuilder().update(fullTableName, columns, values).where('id = ?', resourceId);
    const guard = runFenceGuard(check);
    if (guard) query.andWhere(guard.sql, ...guard.params);

    try {
      await executeFenced(this.#db, check, query.build());
      return updatedResource;
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'UPDATE_RESOURCE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Failed to update resource ${resourceId}: ${error instanceof Error ? error.message : String(error)}`,
          details: { resourceId },
        },
        error,
      );
    }
  }

  async getThreadById({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId?: string;
  }): Promise<StorageThreadType | null> {
    const thread = await this.#db.load<StorageThreadType>({
      tableName: TABLE_THREADS,
      keys: { id: threadId },
    });

    if (!thread || (resourceId !== undefined && thread.resourceId !== resourceId)) return null;

    try {
      const { signalRunId: _signalRunId, ...fields } = thread as StorageThreadType & { signalRunId?: unknown };
      return {
        ...fields,
        createdAt: ensureDate(thread.createdAt) as Date,
        updatedAt: ensureDate(thread.updatedAt) as Date,
        metadata:
          typeof thread.metadata === 'string'
            ? (JSON.parse(thread.metadata || '{}') as Record<string, any>)
            : thread.metadata || {},
      };
    } catch (error) {
      const mastraError = new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'GET_THREAD_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Error processing thread ${threadId}: ${error instanceof Error ? error.message : String(error)}`,
          details: { threadId },
        },
        error,
      );
      this.logger?.error(mastraError.toString());
      this.logger?.trackException(mastraError);
      return null;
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
          id: createStorageErrorId('CLOUDFLARE_D1', 'LIST_THREADS', 'INVALID_PAGE'),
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
          id: createStorageErrorId('CLOUDFLARE_D1', 'LIST_THREADS', 'INVALID_METADATA_KEY'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { metadataKeys: filter?.metadata ? Object.keys(filter.metadata).join(', ') : '' },
        },
        error instanceof Error ? error : new Error('Invalid metadata key'),
      );
    }

    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);
    const { field, direction } = this.parseOrderBy(orderBy);
    const fullTableName = this.#db.getTableName(TABLE_THREADS);

    const mapRowToStorageThreadType = ({
      signalRunId: _signalRunId,
      ...row
    }: Record<string, any>): StorageThreadType => ({
      ...(row as StorageThreadType),
      createdAt: ensureDate(row.createdAt) as Date,
      updatedAt: ensureDate(row.updatedAt) as Date,
      metadata:
        typeof row.metadata === 'string'
          ? (JSON.parse(row.metadata || '{}') as Record<string, any>)
          : row.metadata || {},
    });

    try {
      let countQuery = createSqlBuilder().count().from(fullTableName);
      let selectQuery = createSqlBuilder().select('*').from(fullTableName);

      // Add resourceId filter if provided
      if (filter?.resourceId) {
        countQuery = countQuery.whereAnd('resourceId = ?', filter.resourceId);
        selectQuery = selectQuery.whereAnd('resourceId = ?', filter.resourceId);
      }

      // Add metadata filters if provided (AND logic)
      // Keys are validated above to prevent SQL injection
      if (filter?.metadata && Object.keys(filter.metadata).length > 0) {
        for (const [key, value] of Object.entries(filter.metadata)) {
          // Validate filter value type - only allow scalar types
          if (value !== null && typeof value === 'object') {
            throw new MastraError(
              {
                id: createStorageErrorId('CLOUDFLARE_D1', 'LIST_THREADS', 'INVALID_METADATA_VALUE'),
                domain: ErrorDomain.STORAGE,
                category: ErrorCategory.USER,
                text: `Metadata filter value for key "${key}" must be a scalar type (string, number, boolean, or null), got ${Array.isArray(value) ? 'array' : 'object'}`,
                details: { key, valueType: Array.isArray(value) ? 'array' : 'object' },
              },
              new Error('Invalid metadata filter value type'),
            );
          }

          // Handle null values specially: json_extract returns NULL for null values,
          // and NULL = NULL evaluates to NULL (not true) in SQL
          if (value === null) {
            const condition = `json_extract(metadata, '$.${key}') IS NULL`;
            countQuery = countQuery.whereAnd(condition);
            selectQuery = selectQuery.whereAnd(condition);
          } else {
            // json_extract returns the raw value (unquoted for strings, native for numbers/booleans)
            // Pass native values directly so SQLite compares types correctly
            const condition = `json_extract(metadata, '$.${key}') = ?`;
            // Type assertion is safe here because we've validated above that value is a scalar type
            const filterValue = value as string | number | boolean;
            countQuery = countQuery.whereAnd(condition, filterValue);
            selectQuery = selectQuery.whereAnd(condition, filterValue);
          }
        }
      }

      const countResult = (await this.#db.executeQuery(countQuery.build())) as {
        count: number;
      }[];
      const total = Number(countResult?.[0]?.count ?? 0);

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
      selectQuery = selectQuery.orderBy(field, direction).limit(limitValue).offset(offset);

      const results = (await this.#db.executeQuery(selectQuery.build())) as Record<string, any>[];
      const threads = results.map(mapRowToStorageThreadType);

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
          id: createStorageErrorId('CLOUDFLARE_D1', 'LIST_THREADS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Error listing threads: ${error instanceof Error ? error.message : String(error)}`,
          details: {
            ...(filter?.resourceId && { resourceId: filter.resourceId }),
            hasMetadataFilter: !!filter?.metadata,
          },
        },
        error,
      );
      this.logger?.error(mastraError.toString());
      this.logger?.trackException(mastraError);
      throw mastraError;
    }
  }

  async saveThread({ thread, fence }: { thread: StorageThreadType; fence?: RunFence }): Promise<StorageThreadType> {
    assertNotQueueThreadId(thread.id, 'saveThread');
    const fullTableName = this.#db.getTableName(TABLE_THREADS);
    const check = this.#runFenceCheck(fence, 'saveThread');

    // Prepare the record for SQL insertion
    const threadToSave = {
      id: thread.id,
      resourceId: thread.resourceId,
      title: thread.title,
      metadata: thread.metadata ? JSON.stringify(thread.metadata) : null,
      createdAt: thread.createdAt.toISOString(),
      updatedAt: thread.updatedAt.toISOString(),
    };

    // Process record for SQL insertion
    const processedRecord = await this.#db.processRecord(threadToSave);

    const columns = Object.keys(processedRecord);
    const values = Object.values(processedRecord);

    // A thread saved again keeps its owner and createdAt.
    const updateMap: Record<string, string> = {
      title: 'excluded.title',
      metadata: 'excluded.metadata',
      updatedAt: 'excluded.updatedAt',
    };

    // Use the new insert method with ON CONFLICT
    const { sql, params } = createSqlBuilder()
      .insert(fullTableName, columns, values, ['id'], updateMap, runFenceGuard(check))
      .build();

    try {
      // Skips the update when the id belongs to another resource, which would split the thread's ownership from its
      // messages'. No row comes back then.
      const [saved] = (await this.#db.executeQuery({
        sql: `${sql} WHERE ${fullTableName}.resourceId = excluded.resourceId RETURNING *`,
        params,
      })) as Row[];
      if (!saved) {
        if (check) await assertRunFence(this.#db, check);
        throw new MastraError({
          id: createStorageErrorId('CLOUDFLARE_D1', 'SAVE_THREAD', 'RESOURCE_ID_MISMATCH'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          text: `Thread ${thread.id} already exists and belongs to a different resource. Use updateThreadResourceId to move a thread and its messages to another resource.`,
          details: { threadId: thread.id, resourceId: thread.resourceId },
        });
      }
      return { ...thread, createdAt: new Date(saved.createdAt as string) };
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      if (error instanceof MastraError && error.category === ErrorCategory.USER) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'SAVE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Failed to save thread to ${fullTableName}: ${error instanceof Error ? error.message : String(error)}`,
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
    const check = this.#runFenceCheck(fence, 'updateThread');
    if (this.#db.atomic) {
      return this.#transact('UPDATE_THREAD', check, { threadId: id }, () =>
        this.#transactions.updateThread(id, { title, metadata }),
      );
    }
    const thread = await this.getThreadById({ threadId: id });
    try {
      if (!thread) {
        throw new Error(`Thread ${id} not found`);
      }
      const fullTableName = this.#db.getTableName(TABLE_THREADS);

      const mergedMetadata = {
        ...(typeof thread.metadata === 'string' ? JSON.parse(thread.metadata) : thread.metadata),
        ...(metadata as Record<string, any>),
      };

      const updatedAt = new Date();
      const columns = ['title', 'metadata', 'updatedAt'];
      const values = [title ?? thread.title, JSON.stringify(mergedMetadata), updatedAt.toISOString()];

      const query = createSqlBuilder().update(fullTableName, columns, values).where('id = ?', id);
      const guard = runFenceGuard(check);
      if (guard) query.andWhere(guard.sql, ...guard.params);

      await executeFenced(this.#db, check, query.build());

      return {
        ...thread,
        title: title ?? thread.title,
        metadata: {
          ...(typeof thread.metadata === 'string' ? JSON.parse(thread.metadata) : thread.metadata),
          ...(metadata as Record<string, any>),
        },
        updatedAt,
      };
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'UPDATE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Failed to update thread ${id}: ${error instanceof Error ? error.message : String(error)}`,
          details: { threadId: id },
        },
        error,
      );
    }
  }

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
    if (!this.#db.atomic) return super.updateThreadMetadata({ id, resourceId, update, fence });
    const callerError: { thrown?: unknown } = {};
    return this.#transact(
      'UPDATE_THREAD_METADATA',
      this.#runFenceCheck(fence, 'updateThreadMetadata'),
      { threadId: id },
      () => this.#transactions.updateThreadMetadata({ id, resourceId, update: rethrowing(callerError, update) }),
      callerError,
    );
  }

  override async copyThread(args: StorageCloneThreadInput): Promise<StorageCopyThreadOutput> {
    if (!this.#db.atomic) return super.copyThread(args);
    assertNotQueueThreadId(args.newThreadId, 'copyThread');
    return this.#transact('CLONE_THREAD', undefined, { sourceThreadId: args.sourceThreadId }, () =>
      this.#transactions.copyThread(args),
    );
  }

  /** Messages first: without the Workers binding, a move that fails in between can then be repeated. */
  override async updateThreadResourceId({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId: string;
  }): Promise<StorageThreadType> {
    const thread = await this.getThreadById({ threadId });
    if (!thread) throw new Error(`Thread "${threadId}" not found`);
    if (thread.resourceId === resourceId) return thread;

    const updatedAt = new Date();
    try {
      await executeAllFenced(this.#db, undefined, [
        {
          sql: `UPDATE ${this.#db.getTableName(TABLE_MESSAGES)} SET resourceId = ? WHERE thread_id = ?`,
          params: [resourceId, threadId],
        },
        {
          sql: `UPDATE ${this.#db.getTableName(TABLE_THREADS)} SET resourceId = ?, updatedAt = ? WHERE id = ?`,
          params: [resourceId, updatedAt.toISOString(), threadId],
        },
      ]);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'UPDATE_THREAD_RESOURCE_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId, resourceId },
        },
        error,
      );
    }
    return { ...thread, resourceId, updatedAt };
  }

  async deleteThread({ threadId }: { threadId: string }): Promise<void> {
    if (isQueueThreadId(threadId)) return;

    try {
      const rowsOf = [
        threadId,
        pendingQueueThreadId(threadId),
        takenQueueThreadId(threadId),
        queuedQueueThreadId(threadId),
      ];
      await executeAllFenced(this.#db, undefined, [
        { sql: `DELETE FROM ${this.#db.getTableName(TABLE_THREADS)} WHERE id = ?`, params: [threadId] },
        {
          sql: `DELETE FROM ${this.#db.getTableName(TABLE_MESSAGES)} WHERE thread_id IN (?, ?, ?, ?)`,
          params: rowsOf,
        },
      ]);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'DELETE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Failed to delete thread ${threadId}: ${error instanceof Error ? error.message : String(error)}`,
          details: { threadId },
        },
        error,
      );
    }
  }

  async saveMessages(args: {
    messages: MastraDBMessage[];
    fence?: RunFence;
  }): Promise<{ messages: MastraDBMessage[] }> {
    const { messages } = args;
    if (messages.length === 0) return { messages: [] };
    for (const message of messages) assertNotQueueThreadId(message.threadId, 'saveMessages');
    const check = this.#runFenceCheck(args.fence, 'saveMessages');

    try {
      const now = new Date();
      const threadIds = [...new Set(messages.map(message => message.threadId))];

      // Validate all messages before insert
      for (const [i, message] of messages.entries()) {
        if (!message.id) throw new Error(`Message at index ${i} missing id`);
        if (!message.threadId) {
          throw new Error(`Message at index ${i} missing threadId`);
        }
        if (!message.content) {
          throw new Error(`Message at index ${i} missing content`);
        }
        if (!message.role) {
          throw new Error(`Message at index ${i} missing role`);
        }
        if (!message.resourceId) {
          throw new Error(`Message at index ${i} missing resourceId`);
        }
        const thread = await this.getThreadById({ threadId: message.threadId });
        if (!thread) {
          throw new Error(`Thread ${message.threadId} not found`);
        }
      }

      // Prepare all messages for insertion (set timestamps, thread_id, etc.)
      const messagesToInsert = messages.map(message => {
        const createdAt = message.createdAt ? new Date(message.createdAt) : now;
        return {
          id: message.id,
          thread_id: message.threadId,
          content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
          createdAt: createdAt.toISOString(),
          role: message.role,
          type: message.type || 'v2',
          resourceId: message.resourceId,
        };
      });

      const upserts = await this.#db.upserts({
        tableName: TABLE_MESSAGES,
        records: messagesToInsert,
        createdAt: savedCreatedAt(this.#db.getTableName(TABLE_MESSAGES)),
        check,
      });
      const guard = runFenceGuard(check);
      await executeAllFenced(this.#db, check, [
        ...upserts,
        {
          sql: `UPDATE ${this.#db.getTableName(TABLE_THREADS)} SET updatedAt = ? WHERE ${inJsonArray('id')}${guard ? ` AND ${guard.sql}` : ''}`,
          params: [now.toISOString(), JSON.stringify(threadIds), ...(guard?.params ?? [])],
        },
      ]);

      this.logger.debug(`Saved ${messages.length} messages`);
      const list = new MessageList().add(messages, 'memory');
      return { messages: list.get.all.db() };
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'SAVE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Failed to save messages: ${error instanceof Error ? error.message : String(error)}`,
        },
        error,
      );
    }
  }

  private _sortMessages(messages: MastraDBMessage[], field: string, direction: string): MastraDBMessage[] {
    return messages.sort((a, b) => {
      const isDateField = field === 'createdAt' || field === 'updatedAt';
      const aValue = isDateField ? new Date((a as any)[field]).getTime() : (a as any)[field];
      const bValue = isDateField ? new Date((b as any)[field]).getTime() : (b as any)[field];

      if (aValue === bValue) {
        return direction === 'ASC' ? compareIds(a.id, b.id) : compareIds(b.id, a.id);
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
   * Fetches the messages named by `include` together with their surrounding context.
   *
   * @param include - Message ids to pin, each with an optional before/after window.
   * @param resourceId - When set, restricts both the pinned messages and their context
   * to that resource so an id from another resource returns nothing.
   */
  private async _getIncludedMessages(include: StorageListMessagesInput['include'], resourceId?: string) {
    if (!include || include.length === 0) return null;

    const tableName = this.#db.getTableName(TABLE_MESSAGES);
    const resourceCondition = resourceId ? ` AND resourceId = ?` : '';

    const columns = 'id, content, role, type, createdAt, thread_id AS threadId, resourceId';
    const scope = resourceId ? [resourceId] : [];
    const targets = await this.#db.executeQuery({
      sql: `SELECT ${columns} FROM ${tableName} WHERE ${inJsonArray('id')}${resourceCondition}`,
      params: [JSON.stringify(include.map(item => item.id)), ...scope],
    });
    if (!isArrayOfRecords(targets)) return [];
    const byId = new Map(targets.map(row => [row.id, row]));
    const allMessages = [...targets];
    const windows = include.flatMap(({ id, withPreviousMessages = 0, withNextMessages = 0 }) => {
      const target = byId.get(id);
      if (!target) return [];
      return [
        { target, limit: withPreviousMessages, op: '<', direction: 'DESC' },
        { target, limit: withNextMessages, op: '>', direction: 'ASC' },
      ].filter(window => window.limit > 0);
    });

    // D1 allows at most five terms in a compound SELECT.
    const maxTerms = 5;
    for (let start = 0; start < windows.length; start += maxTerms) {
      const params: (string | number)[] = [];
      const terms = windows.slice(start, start + maxTerms).map(({ target, limit, op, direction }) => {
        params.push(String(target.threadId), ...scope, String(target.createdAt), String(target.id), limit);
        return `SELECT * FROM (
          SELECT ${columns} FROM ${tableName}
          WHERE thread_id = ?${resourceCondition} AND (createdAt, id) ${op} (?, ?)
          ORDER BY createdAt ${direction}, id ${direction} LIMIT ?
        )`;
      });
      const rows = await this.#db.executeQuery({ sql: terms.join(' UNION ALL '), params });
      if (isArrayOfRecords(rows)) allMessages.push(...rows);
    }

    // Parse message content and deduplicate
    const seen = new Set<string>();
    const processedMessages = allMessages
      .filter((message: Record<string, any>) => {
        const id = message.id as string;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      })
      .map((message: Record<string, any>) => {
        const processedMsg: Record<string, any> = {};
        for (const [key, value] of Object.entries(message)) {
          if (key === `type` && value === `v2`) continue;
          processedMsg[key] = deserializeValue(value);
        }
        return processedMsg;
      });

    return processedMessages;
  }

  public async listMessagesById({ messageIds }: { messageIds: string[] }): Promise<{ messages: MastraDBMessage[] }> {
    if (messageIds.length === 0) return { messages: [] };
    const fullTableName = this.#db.getTableName(TABLE_MESSAGES);
    const messages: any[] = [];

    try {
      const query = createSqlBuilder()
        .select(['id', 'content', 'role', 'type', 'createdAt', 'thread_id AS threadId', 'resourceId'])
        .from(fullTableName)
        .where(inJsonArray('id'), JSON.stringify(messageIds));

      query.orderBy('createdAt', 'DESC');

      const { sql, params } = query.build();

      const result = await this.#db.executeQuery({ sql, params });

      if (Array.isArray(result)) messages.push(...result);

      // Parse message content
      const processedMessages = messages.map(message => {
        const processedMsg: Record<string, any> = {};

        for (const [key, value] of Object.entries(message)) {
          if (key === `type` && value === `v2`) continue;
          processedMsg[key] = deserializeValue(value);
        }

        return processedMsg;
      });
      this.logger.debug(`Retrieved ${messages.length} messages`);
      const list = new MessageList().add(processedMessages as MastraMessageV1[] | MastraDBMessage[], 'memory');
      return { messages: list.get.all.db() };
    } catch (error) {
      const mastraError = new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'LIST_MESSAGES_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Failed to retrieve messages by ID: ${error instanceof Error ? error.message : String(error)}`,
          details: { messageIds: JSON.stringify(messageIds) },
        },
        error,
      );
      this.logger?.error(mastraError.toString());
      this.logger?.trackException(mastraError);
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
          id: createStorageErrorId('CLOUDFLARE_D1', 'LIST_MESSAGES', 'INVALID_THREAD_ID'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: Array.isArray(threadId) ? threadId.join(',') : threadId },
        },
        new Error('threadId must be a non-empty string or array of non-empty strings'),
      );
    }

    for (const id of threadIds) assertNotQueueThreadId(id, 'listMessages');

    return this.#listMessages(threadIds, args);
  }

  public override async listMessagesByResourceId(
    args: StorageListMessagesByResourceIdInput,
  ): Promise<StorageListMessagesOutput> {
    if (typeof args.resourceId !== 'string' || !args.resourceId.trim()) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'LIST_MESSAGES_BY_RESOURCE_ID', 'INVALID_QUERY'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { resourceId: args.resourceId ?? '' },
        },
        new Error('resourceId is required'),
      );
    }
    return this.#listMessages(undefined, args);
  }

  /** Lists the messages of `threadIds`, or without them every message of `resourceId`. */
  async #listMessages(
    threadIds: string[] | undefined,
    args: Omit<StorageListMessagesInput, 'threadId'>,
  ): Promise<StorageListMessagesOutput> {
    const { resourceId, include, filter, perPage: perPageInput, page = 0, orderBy } = args;
    const inThreads = threadIds ? inJsonArray('thread_id') : '1';
    const threadParams = threadIds ? [JSON.stringify(threadIds)] : [];

    if (page < 0) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'LIST_MESSAGES', 'INVALID_PAGE'),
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
      const fullTableName = this.#db.getTableName(TABLE_MESSAGES);

      // Step 1: Get paginated messages from the thread first (without excluding included ones)
      let query = `
        SELECT id, content, role, type, createdAt, thread_id AS threadId, resourceId
        FROM ${fullTableName}
        WHERE ${inThreads}
      `;
      const queryParams: any[] = [...threadParams];

      if (resourceId) {
        query += ` AND resourceId = ?`;
        queryParams.push(resourceId);
      }

      const dateRange = filter?.dateRange;
      if (dateRange?.start) {
        const startDate =
          dateRange.start instanceof Date ? serializeDate(dateRange.start) : serializeDate(new Date(dateRange.start));
        const startOp = dateRange.startExclusive ? '>' : '>=';
        query += ` AND createdAt ${startOp} ?`;
        queryParams.push(startDate);
      }

      if (dateRange?.end) {
        const endDate =
          dateRange.end instanceof Date ? serializeDate(dateRange.end) : serializeDate(new Date(dateRange.end));
        const endOp = dateRange.endExclusive ? '<' : '<=';
        query += ` AND createdAt ${endOp} ?`;
        queryParams.push(endDate);
      }

      const metadataConditions: string[] = [];
      addSqliteMetadataFilter(metadataConditions, queryParams, metadataFilter);
      if (metadataConditions.length > 0) {
        query += ` AND ${metadataConditions.join(' AND ')}`;
      }

      // Build ORDER BY clause
      const { field, direction } = this.parseOrderBy(orderBy, 'ASC');

      // When perPage is 0 with no includes, there's nothing to return.
      if (perPage === 0 && (!include || include.length === 0)) {
        return { messages: [], total: 0, page, perPage: perPageForResponse, hasMore: false };
      }

      // When perPage is 0 and we have include targets, skip COUNT and data queries.
      // This is the semantic recall path where we only need the included messages.
      if (perPage === 0 && include && include.length > 0) {
        const includeResult = await this._getIncludedMessages(include, resourceId);
        if (!Array.isArray(includeResult) || includeResult.length === 0) {
          return { messages: [], total: 0, page, perPage: perPageForResponse, hasMore: false };
        }
        const list = new MessageList().add(includeResult as MastraMessageV1[] | MastraDBMessage[], 'memory');
        return {
          messages: this._sortMessages(list.get.all.db(), field, direction),
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      query += ` ORDER BY "${field}" ${direction}, id ${direction}`;

      // Apply pagination
      if (perPage !== Number.MAX_SAFE_INTEGER) {
        query += ` LIMIT ? OFFSET ?`;
        queryParams.push(perPage, offset);
      }

      const results = await this.#db.executeQuery({ sql: query, params: queryParams });

      // Parse message content
      const paginatedMessages = (isArrayOfRecords(results) ? results : []).map((message: Record<string, any>) => {
        const processedMsg: Record<string, any> = {};
        for (const [key, value] of Object.entries(message)) {
          if (key === `type` && value === `v2`) continue;
          processedMsg[key] = deserializeValue(value);
        }
        return processedMsg;
      });

      const paginatedCount = paginatedMessages.length;

      // Get total count
      let countQuery = `SELECT count() as count FROM ${fullTableName} WHERE ${inThreads}`;
      const countParams: any[] = [...threadParams];

      if (resourceId) {
        countQuery += ` AND resourceId = ?`;
        countParams.push(resourceId);
      }

      if (dateRange?.start) {
        const startDate =
          dateRange.start instanceof Date ? serializeDate(dateRange.start) : serializeDate(new Date(dateRange.start));
        const startOp = dateRange.startExclusive ? '>' : '>=';
        countQuery += ` AND createdAt ${startOp} ?`;
        countParams.push(startDate);
      }

      if (dateRange?.end) {
        const endDate =
          dateRange.end instanceof Date ? serializeDate(dateRange.end) : serializeDate(new Date(dateRange.end));
        const endOp = dateRange.endExclusive ? '<' : '<=';
        countQuery += ` AND createdAt ${endOp} ?`;
        countParams.push(endDate);
      }

      const countMetadataConditions: string[] = [];
      addSqliteMetadataFilter(countMetadataConditions, countParams, metadataFilter);
      if (countMetadataConditions.length > 0) {
        countQuery += ` AND ${countMetadataConditions.join(' AND ')}`;
      }

      const countResult = (await this.#db.executeQuery({ sql: countQuery, params: countParams })) as {
        count: number;
      }[];
      const total = Number(countResult[0]?.count ?? 0);

      // Only return early if there are no messages AND no includes to process
      if (total === 0 && paginatedCount === 0 && (!include || include.length === 0)) {
        return {
          messages: [],
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      // Step 2: Add included messages with context (if any), excluding duplicates
      const messageIds = new Set(paginatedMessages.map((m: Record<string, any>) => m.id as string));
      let includeMessages: MastraDBMessage[] = [];

      if (include && include.length > 0) {
        // Use the existing _getIncludedMessages helper, but adapt it for listMessages format
        const includeResult = (await this._getIncludedMessages(include, resourceId)) as MastraDBMessage[];
        if (Array.isArray(includeResult)) {
          includeMessages = includeResult;

          // Deduplicate: only add messages that aren't already in the paginated results
          for (const includeMsg of includeMessages) {
            if (!messageIds.has(includeMsg.id)) {
              paginatedMessages.push(includeMsg);
              messageIds.add(includeMsg.id);
            }
          }
        }
      }

      // Use MessageList for proper deduplication and format conversion to V2
      const list = new MessageList().add(paginatedMessages as MastraMessageV1[] | MastraDBMessage[], 'memory');
      const finalMessages = this._sortMessages(list.get.all.db(), field, direction);

      // Calculate hasMore based on pagination window
      // If all thread messages have been returned (through pagination or include), hasMore = false
      // Otherwise, check if there are more pages in the pagination window
      const threadIdSet = new Set(threadIds);
      const returnedThreadMessageIds = new Set(
        finalMessages.filter(m => m.threadId && threadIdSet.has(m.threadId)).map(m => m.id),
      );
      const allThreadMessagesReturned = returnedThreadMessageIds.size >= total;
      // Includes are fetched by id and ignore `filter.dateRange`, so a pinned message from outside
      // the range must not count as coverage for messages the count query still reports as unread.
      // A date range is therefore treated like a metadata filter: rely on the pagination window.
      const hasMore =
        !threadIds || metadataFilter || dateRange?.start || dateRange?.end
          ? perPageInput !== false && offset + paginatedCount < total
          : perPageInput !== false && !allThreadMessagesReturned && offset + perPage < total;

      return {
        messages: finalMessages,
        total,
        page,
        perPage: perPageForResponse,
        hasMore,
      };
    } catch (error: any) {
      // Re-throw USER errors (validation errors) directly so callers get proper 400 responses
      if (error instanceof MastraError && error.category === ErrorCategory.USER) {
        throw error;
      }
      const mastraError = new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'LIST_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Failed to list messages for ${threadIds ? `thread ${threadIds.join(',')}` : `resource ${resourceId}`}: ${
            error instanceof Error ? error.message : String(error)
          }`,
          details: {
            threadId: threadIds?.join(',') ?? '',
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

  async updateMessages(args: {
    messages: (Partial<Omit<MastraDBMessage, 'createdAt'>> & {
      id: string;
      content?: {
        metadata?: MastraMessageContentV2['metadata'];
        content?: MastraMessageContentV2['content'];
      };
    })[];
    fence?: RunFence;
  }): Promise<MastraDBMessage[]> {
    const { messages } = args;
    this.logger.debug('Updating messages', { count: messages.length });

    if (!messages.length) {
      return [];
    }
    for (const message of messages) assertNotQueueThreadId(message.threadId, 'updateMessages');
    const check = this.#runFenceCheck(args.fence, 'updateMessages');
    const guard = runFenceGuard(check);
    const guardSql = guard ? ` AND ${guard.sql}` : '';
    const guardParams = guard?.params ?? [];

    const messageIds = messages.map(m => m.id);
    const fullTableName = this.#db.getTableName(TABLE_MESSAGES);
    const threadsTableName = this.#db.getTableName(TABLE_THREADS);

    try {
      // Get existing messages
      const selectQuery = `SELECT id, content, role, type, createdAt, thread_id AS threadId, resourceId FROM ${fullTableName} WHERE ${inJsonArray('id')} AND ${NOT_A_SIGNAL}`;
      const existingMessages = (await this.#db.executeQuery({
        sql: selectQuery,
        params: [JSON.stringify(messageIds)],
      })) as any[];

      if (existingMessages.length === 0) {
        return [];
      }

      // Parse content from string to object for merging
      const parsedExistingMessages = existingMessages.map(msg => {
        if (typeof msg.content === 'string') {
          try {
            msg.content = JSON.parse(msg.content);
          } catch {
            // ignore if not valid json
          }
        }
        return msg;
      });

      const threadIdsToUpdate = new Set<string>();
      const updateQueries: Statement[] = [];

      for (const existingMessage of parsedExistingMessages) {
        const updatePayload = messages.find(m => m.id === existingMessage.id);
        if (!updatePayload) continue;

        const { id, ...fieldsToUpdate } = updatePayload;
        if (Object.keys(fieldsToUpdate).length === 0) continue;

        threadIdsToUpdate.add(existingMessage.threadId!);
        if (
          'threadId' in updatePayload &&
          updatePayload.threadId &&
          updatePayload.threadId !== existingMessage.threadId
        ) {
          threadIdsToUpdate.add(updatePayload.threadId as string);
        }

        const setClauses: string[] = [];
        const values: any[] = [];

        const updatableFields = { ...fieldsToUpdate };

        // Special handling for content: merge in code, then update the whole field
        if (updatableFields.content) {
          const existingContent = existingMessage.content || {};
          const newContent = {
            ...existingContent,
            ...updatableFields.content,
            // Deep merge metadata if it exists on both
            ...(existingContent?.metadata && updatableFields.content.metadata
              ? {
                  metadata: {
                    ...existingContent.metadata,
                    ...updatableFields.content.metadata,
                  },
                }
              : {}),
          };
          setClauses.push(`content = ?`);
          values.push(JSON.stringify(newContent));
          delete updatableFields.content;
        }

        // Handle other fields
        for (const key in updatableFields) {
          if (Object.prototype.hasOwnProperty.call(updatableFields, key)) {
            const dbColumn = key === 'threadId' ? 'thread_id' : key;
            setClauses.push(`${dbColumn} = ?`);
            values.push(updatableFields[key as keyof typeof updatableFields]);
          }
        }

        if (setClauses.length > 0) {
          values.push(id, ...guardParams);
          const updateQuery = `UPDATE ${fullTableName} SET ${setClauses.join(', ')} WHERE id = ?${guardSql}`;
          updateQueries.push({ sql: updateQuery, params: values });
        }
      }

      // Update thread timestamps
      if (threadIdsToUpdate.size > 0) {
        updateQueries.push({
          sql: `UPDATE ${threadsTableName} SET updatedAt = ? WHERE ${inJsonArray('id')}${guardSql}`,
          params: [new Date().toISOString(), JSON.stringify(Array.from(threadIdsToUpdate)), ...guardParams],
        });
      }

      await executeAllFenced(this.#db, check, updateQueries);

      // Re-fetch updated messages
      const updatedMessages = (await this.#db.executeQuery({
        sql: selectQuery,
        params: [JSON.stringify(messageIds)],
      })) as any[];

      // Parse content back to objects
      return updatedMessages.map(message => {
        if (typeof message.content === 'string') {
          try {
            message.content = JSON.parse(message.content);
          } catch {
            // ignore if not valid json
          }
        }
        return message;
      });
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'UPDATE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { count: messages.length },
        },
        error,
      );
    }
  }

  async deleteMessages(messageIds: string[], options?: { fence?: RunFence }): Promise<void> {
    if (messageIds.length === 0) return;

    const fullTableName = this.#db.getTableName(TABLE_MESSAGES);
    const threadsTableName = this.#db.getTableName(TABLE_THREADS);
    const check = this.#runFenceCheck(options?.fence, 'deleteMessages');
    const guard = runFenceGuard(check);

    try {
      // Get unique thread IDs from messages before deleting
      const selectQuery = `SELECT DISTINCT thread_id FROM ${fullTableName} WHERE ${inJsonArray('id')} AND ${NOT_A_SIGNAL}`;
      const threadResults = (await this.#db.executeQuery({
        sql: selectQuery,
        params: [JSON.stringify(messageIds)],
      })) as any[];
      const threadIds = threadResults.map((r: any) => r.thread_id).filter(Boolean);

      // Delete the messages, then update the timestamps of the affected threads
      const guardSql = guard ? ` AND ${guard.sql}` : '';
      const guardParams = guard?.params ?? [];
      await executeAllFenced(this.#db, check, [
        {
          sql: `DELETE FROM ${fullTableName} WHERE ${inJsonArray('id')} AND ${NOT_A_SIGNAL}${guardSql}`,
          params: [JSON.stringify(messageIds), ...guardParams],
        },
        {
          sql: `UPDATE ${threadsTableName} SET updatedAt = ? WHERE ${inJsonArray('id')}${guardSql}`,
          params: [new Date().toISOString(), JSON.stringify(threadIds), ...guardParams],
        },
      ]);
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'DELETE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { messageIds: JSON.stringify(messageIds) },
        },
        error,
      );
    }
  }

  // Pending agent signals. Only with the Workers binding, see `supportsPendingSignals`.

  /** The fence of a claim or close, which must belong to the run it acts for. */
  #signalFenceCheck(fence: RunFence | undefined, runId: string, operation: string): RunFenceCheck | undefined {
    if (!fence) return undefined;
    if (fence.runId !== runId) throw new RunFenceConflictError(fence, operation);
    return { claimsTable: this.#fencesTable, fence, operation };
  }

  override async setSignalRun({ threadId, runId }: { threadId: string; runId: string }): Promise<void> {
    assertNotQueueThreadId(threadId, 'setSignalRun');
    return this.#transact('SET_SIGNAL_RUN', undefined, { threadId, runId }, () =>
      write(this.#transactions.setSignalRun(threadId, runId)),
    );
  }

  async #admitSignalRun(args: TryAdmitSignalRunArgs): Promise<TryAdmitSignalRunResult> {
    const { threadId, fence } = args;
    assertNotQueueThreadId(threadId, 'tryAdmitSignalRun');
    return this.#transact('TRY_ADMIT_SIGNAL_RUN', undefined, { threadId, runId: fence.runId }, () =>
      this.#transactions.admitSignalRun(args),
    );
  }

  override async getSignalRun({ threadId }: { threadId: string }): Promise<string | null> {
    assertNotQueueThreadId(threadId, 'getSignalRun');
    return this.#transact('GET_SIGNAL_RUN', undefined, { threadId }, () => this.#transactions.getSignalRun(threadId));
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
    const { id, threadId, resourceId } = message;
    if (!threadId) throw new Error('Thread ID is required');
    if (!resourceId) throw new Error('Resource ID is required');
    assertNotQueueThreadId(threadId, 'enqueuePendingSignal');
    return this.#transact('ENQUEUE_PENDING_SIGNAL', undefined, { threadId, id }, () =>
      this.#transactions.enqueueSignal({ message: { ...message, threadId }, toRunId, queued }),
    );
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
    const check = this.#signalFenceCheck(fence, runId, 'claimPendingSignals');
    return this.#transact('CLAIM_PENDING_SIGNALS', check, { threadId, runId }, () =>
      this.#transactions.claimSignals({ threadId, runId, consumedIds }),
    );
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
    const check = this.#signalFenceCheck(fence, runId, 'closeSignalRun');
    return this.#transact('CLOSE_SIGNAL_RUN', check, { threadId, runId }, () =>
      write(this.#transactions.closeSignalRun({ threadId, runId, consumedIds, fenced: !!check })),
    );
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
    return this.#transact('CANCEL_PENDING_SIGNALS', undefined, { threadId }, () =>
      this.#transactions.cancelSignals({ threadId, ids, forRunId }),
    );
  }

  override async listPendingSignals({ threadId }: { threadId: string }): Promise<MastraDBMessage[]> {
    assertNotQueueThreadId(threadId, 'listPendingSignals');
    return this.#transact('LIST_PENDING_SIGNALS', undefined, { threadId }, () =>
      this.#transactions.listSignals(threadId),
    );
  }
}

/** `callback`, noting the error it throws, to tell it from an error of storage. */
function rethrowing<A, R>(callerError: { thrown?: unknown }, callback: (arg: A) => R): (arg: A) => R {
  return arg => {
    try {
      return callback(arg);
    } catch (error) {
      callerError.thrown = error;
      throw error;
    }
  };
}
