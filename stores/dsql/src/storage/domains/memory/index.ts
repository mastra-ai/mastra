import { MessageList } from '@mastra/core/agent';
import type { MastraMessageContentV2 } from '@mastra/core/agent';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { MastraMessageV1, MastraDBMessage, StorageThreadType } from '@mastra/core/memory';
import {
  MemoryStorage,
  normalizePerPage,
  calculatePagination,
  TABLE_MESSAGES,
  TABLE_RESOURCES,
  TABLE_THREADS,
  TABLE_SCHEMAS,
  TABLE_MEMORY_RUN_FENCES,
  RUN_FENCING_TABLE_SCHEMAS,
  createStorageErrorId,
  isRunFenceConflictError,
  resolveRunFence,
  storageMessageMatchesMetadataFilter,
  validateStorageMetadataFilter,
  executeRetentionPrune,
  resolveRetentionTargets,
  retentionCutoffMs,
} from '@mastra/core/storage';
import type {
  RunFence,
  StorageResourceType,
  StorageListMessagesInput,
  StorageListMessagesOutput,
  StorageListThreadsInput,
  StorageListThreadsOutput,
  CreateIndexOptions,
  TABLE_NAMES,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
} from '@mastra/core/storage';
import { withRetry } from '../../../shared/retry';
import { DsqlDB, resolveDsqlConfig } from '../../db';
import type { DsqlDomainConfig } from '../../db';
import { normalizeDefaultIndexNames } from '../../db/constraint-utils';
import { assertRunFence, DB_NOW_MS, isRetriableRunFenceWrite, withRunFence } from '../../db/run-fencing';
import type { Queryable } from '../../db/run-fencing';
import { getTableName, getSchemaName } from '../utils';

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

export class MemoryDSQL extends MemoryStorage {
  override readonly supportsPartialThreadUpdate = true;
  #db: DsqlDB;
  #schema: string;
  #skipDefaultIndexes?: boolean;
  #indexes?: CreateIndexOptions[];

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

  constructor(config: DsqlDomainConfig) {
    super();
    const { client, schemaName, skipDefaultIndexes, indexes } = resolveDsqlConfig(config);
    this.#db = new DsqlDB({ client, schemaName, skipDefaultIndexes });
    this.#schema = schemaName || 'public';
    this.#skipDefaultIndexes = skipDefaultIndexes;
    // Filter indexes to only those for tables managed by this domain
    this.#indexes = indexes?.filter(idx => (MemoryDSQL.MANAGED_TABLES as readonly string[]).includes(idx.table));
  }

  async init(): Promise<void> {
    await this.#db.createTable({ tableName: TABLE_THREADS, schema: TABLE_SCHEMAS[TABLE_THREADS] });
    await this.#db.createTable({ tableName: TABLE_MESSAGES, schema: TABLE_SCHEMAS[TABLE_MESSAGES] });
    await this.#db.createTable({ tableName: TABLE_RESOURCES, schema: TABLE_SCHEMAS[TABLE_RESOURCES] });
    await this.#db.alterTable({
      tableName: TABLE_MESSAGES,
      schema: TABLE_SCHEMAS[TABLE_MESSAGES],
      ifNotExists: ['resourceId'],
    });
    await this.#db.createTable({
      tableName: TABLE_MEMORY_RUN_FENCES as TABLE_NAMES,
      schema: RUN_FENCING_TABLE_SCHEMAS[TABLE_MEMORY_RUN_FENCES],
    });
    await this.createDefaultIndexes();
    await this.createCustomIndexes();
  }

  /**
   * Returns default index definitions for the memory domain tables.
   * Note: Aurora DSQL does not support ASC/DESC in index columns.
   */
  getDefaultIndexDefinitions(): CreateIndexOptions[] {
    const schemaPrefix = this.#schema !== 'public' ? `${this.#schema}_` : '';
    return normalizeDefaultIndexNames([
      {
        name: `${schemaPrefix}mastra_threads_resourceid_createdat_idx`,
        table: TABLE_THREADS,
        columns: ['resourceId', 'createdAt'],
      },
      {
        name: `${schemaPrefix}mastra_messages_thread_id_createdat_idx`,
        table: TABLE_MESSAGES,
        columns: ['thread_id', 'createdAt'],
      },
    ]);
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

  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const targets = resolveRetentionTargets({ policies, descriptor: MemoryDSQL.retentionTables, order: ['runFences'] });
    return executeRetentionPrune({
      domain: 'memory',
      targets,
      options,
      cutoffFor: (target, now) => retentionCutoffMs(target.policy, now),
      deleteBatch: (target, cutoff, limit) =>
        this.#db.pruneBatch({ tableName: target.table as TABLE_NAMES, column: target.column, cutoff, limit }),
    });
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.clearTable({ tableName: TABLE_MESSAGES });
    await this.#db.clearTable({ tableName: TABLE_THREADS });
    await this.#db.clearTable({ tableName: TABLE_RESOURCES });
    await this.#db.clearTable({ tableName: TABLE_MEMORY_RUN_FENCES as TABLE_NAMES });
  }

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

  async raiseRunFence(fence: RunFence): Promise<boolean> {
    try {
      // One statement: inserts the first fence, raises an older one, and
      // re-affirms an identical one; any other existing fence is left alone
      // and no row comes back. Every write un-retires the fence.
      const { result } = await withRetry(
        () =>
          this.#db.client.oneOrNone(
            `INSERT INTO ${this.#runFencesTable()} AS f ("runId", generation, "ownerId")
             VALUES ($1, $2, $3)
             ON CONFLICT ("runId") DO UPDATE
             SET generation = EXCLUDED.generation, "ownerId" = EXCLUDED."ownerId", "retiredAt" = NULL
             WHERE f.generation < EXCLUDED.generation
                OR (f.generation = EXCLUDED.generation AND f."ownerId" = EXCLUDED."ownerId")
             RETURNING "runId"`,
            [fence.runId, fence.generation, fence.ownerId],
          ),
        { isRetriable: isRetriableRunFenceWrite },
      );
      return result !== null;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'RAISE_RUN_FENCE', 'FAILED'),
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
      const { result } = await withRetry(
        () =>
          this.#db.client.oneOrNone(
            `UPDATE ${this.#runFencesTable()} SET "retiredAt" = ${DB_NOW_MS}
             WHERE "runId" = $1 AND generation = $2 AND "ownerId" = $3
             RETURNING "runId"`,
            [fence.runId, fence.generation, fence.ownerId],
          ),
        { isRetriable: isRetriableRunFenceWrite },
      );
      return result !== null;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'RETIRE_RUN_FENCE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runId: fence.runId },
        },
        error,
      );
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

  async getThreadById({ threadId }: { threadId: string }): Promise<StorageThreadType | null> {
    try {
      const tableName = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });

      const thread = await this.#db.client.oneOrNone<StorageThreadType & { createdAtZ: Date; updatedAtZ: Date }>(
        `SELECT * FROM ${tableName} WHERE id = $1`,
        [threadId],
      );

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
          id: createStorageErrorId('DSQL', 'GET_THREAD_BY_ID', 'FAILED'),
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
      this.validatePaginationInput(page, perPageInput ?? 100);
    } catch (error) {
      throw new MastraError({
        id: createStorageErrorId('DSQL', 'LIST_THREADS', 'INVALID_PAGE'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: error instanceof Error ? error.message : 'Invalid pagination parameters',
        details: { page, ...(perPageInput !== undefined && { perPage: perPageInput }) },
      });
    }

    const perPage = normalizePerPage(perPageInput, 100);

    try {
      this.validateMetadataKeys(filter?.metadata);
    } catch (error) {
      throw new MastraError({
        id: createStorageErrorId('DSQL', 'LIST_THREADS', 'INVALID_METADATA_KEY'),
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

      if (filter?.resourceId) {
        whereClauses.push(`"resourceId" = $${paramIndex}`);
        queryParams.push(filter.resourceId);
        paramIndex++;
      }

      // Aurora DSQL stores JSONB as TEXT, so cast to jsonb for containment operator
      if (filter?.metadata && Object.keys(filter.metadata).length > 0) {
        for (const [key, value] of Object.entries(filter.metadata)) {
          whereClauses.push(`metadata::jsonb @> $${paramIndex}::jsonb`);
          queryParams.push(JSON.stringify({ [key]: value }));
          paramIndex++;
        }
      }

      const whereClause = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
      const baseQuery = `FROM ${tableName} ${whereClause}`;

      const countQuery = `SELECT COUNT(*) ${baseQuery}`;
      const countResult = await this.#db.client.one(countQuery, queryParams);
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
      const dataQuery = `SELECT id, "resourceId", title, metadata, "createdAt", "createdAtZ", "updatedAt", "updatedAtZ" ${baseQuery} ORDER BY "${field}" ${direction} LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`;
      const rows = await this.#db.client.manyOrNone<StorageThreadType & { createdAtZ: Date; updatedAtZ: Date }>(
        dataQuery,
        [...queryParams, limitValue, offset],
      );

      const threads: StorageThreadType[] = (rows || []).map(thread => ({
        id: thread.id,
        resourceId: thread.resourceId,
        title: thread.title,
        metadata: typeof thread.metadata === 'string' ? JSON.parse(thread.metadata) : thread.metadata,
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
          id: createStorageErrorId('DSQL', 'LIST_THREADS', 'FAILED'),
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
    const tableName = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
    const createdAt = toUtcISOString(thread.createdAt);
    const updatedAt = toUtcISOString(thread.updatedAt);

    await withRetry(
      async () => {
        await this.#fenced(fence, 'saveThread', q =>
          q.none(
            `INSERT INTO ${tableName} (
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
            "resourceId" = EXCLUDED."resourceId",
            title = EXCLUDED.title,
            metadata = EXCLUDED.metadata,
            "createdAt" = EXCLUDED."createdAt",
            "createdAtZ" = EXCLUDED."createdAtZ",
            "updatedAt" = EXCLUDED."updatedAt",
            "updatedAtZ" = EXCLUDED."updatedAtZ"`,
            [
              thread.id,
              thread.resourceId,
              thread.title,
              thread.metadata ? JSON.stringify(thread.metadata) : null,
              createdAt,
              createdAt,
              updatedAt,
              updatedAt,
            ],
          ),
        );
      },
      {
        onRetry: (error, attempt, delay) => {
          this.logger?.warn?.(`saveThread retry ${attempt} for ${thread.id} after ${delay}ms: ${error.message}`);
        },
      },
    ).catch(error => {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'SAVE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            threadId: thread.id,
          },
        },
        error,
      );
    });

    return thread;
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
    const threadTableName = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });

    const { result } = await withRetry(
      () =>
        // Read and update in the same fenced scope so a fenced update cannot
        // merge metadata read before a newer owner's write.
        this.#fenced(fence, 'updateThread', async q => {
          const existingThread = await q.oneOrNone<{ metadata: unknown }>(
            `SELECT metadata FROM ${threadTableName} WHERE id = $1`,
            [id],
          );
          if (!existingThread) {
            throw new MastraError({
              id: createStorageErrorId('DSQL', 'UPDATE_THREAD', 'NOT_FOUND'),
              domain: ErrorDomain.STORAGE,
              category: ErrorCategory.USER,
              text: `Thread ${id} not found`,
              details: {
                threadId: id,
                title: title ?? null,
              },
            });
          }

          const existingMetadata =
            typeof existingThread.metadata === 'string'
              ? JSON.parse(existingThread.metadata)
              : (existingThread.metadata as Record<string, unknown> | null);

          // Merge the existing metadata with the new metadata
          const mergedMetadata = {
            ...existingMetadata,
            ...metadata,
          };

          const now = new Date().toISOString();
          return q.one<StorageThreadType & { createdAtZ: Date; updatedAtZ: Date }>(
            `UPDATE ${threadTableName}
                      SET 
                          title = COALESCE($1, title),
                          metadata = $2,
                          "updatedAt" = $3::timestamp,
                          "updatedAtZ" = $4::timestamptz
                      WHERE id = $5
                      RETURNING *
                  `,
            [title ?? null, JSON.stringify(mergedMetadata), now, now, id],
          );
        }).then(thread => ({
          id: thread.id,
          resourceId: thread.resourceId,
          title: thread.title,
          metadata: typeof thread.metadata === 'string' ? JSON.parse(thread.metadata) : thread.metadata,
          createdAt: thread.createdAtZ || thread.createdAt,
          updatedAt: thread.updatedAtZ || thread.updatedAt,
        })),
      {
        onRetry: (error, attempt, delay) => {
          this.logger?.warn?.(`updateThread retry ${attempt} for ${id} after ${delay}ms: ${error.message}`);
        },
      },
    ).catch(error => {
      // Re-throw MastraErrors as-is (e.g., thread not found)
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'UPDATE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            threadId: id,
            title: title ?? null,
          },
        },
        error,
      );
    });

    return result;
  }

  async deleteThread({ threadId }: { threadId: string }): Promise<void> {
    const tableName = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
    const threadTableName = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });

    await withRetry(
      async () => {
        await this.#db.client.tx(async t => {
          // First delete all messages associated with this thread
          await t.none(`DELETE FROM ${tableName} WHERE thread_id = $1`, [threadId]);

          // Then delete the thread
          await t.none(`DELETE FROM ${threadTableName} WHERE id = $1`, [threadId]);
        });
      },
      {
        onRetry: (error, attempt, delay) => {
          this.logger?.warn?.(`deleteThread retry ${attempt} for ${threadId} after ${delay}ms: ${error.message}`);
        },
      },
    ).catch(error => {
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'DELETE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            threadId,
          },
        },
        error,
      );
    });
  }

  async updateThreadResourceId({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId: string;
  }): Promise<StorageThreadType> {
    const threadTableName = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });
    const messagesTableName = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });

    const { result } = await withRetry(
      async () => {
        // Aurora DSQL uses optimistic concurrency control, so nothing blocks here, but
        // wrapping the thread read plus both updates in a single transaction means two concurrent
        // transfers of the same thread conflict at commit. The loser is aborted and retried by
        // withRetry against fresh state, so ownership can never end up split across resources.
        return await this.#db.client.tx(async t => {
          const thread = await t.oneOrNone<StorageThreadType & { createdAtZ: Date; updatedAtZ: Date }>(
            `SELECT * FROM ${threadTableName} WHERE id = $1`,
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

          const now = new Date().toISOString();
          await t.none(
            `UPDATE ${threadTableName} SET "resourceId" = $1, "updatedAt" = $2::timestamp, "updatedAtZ" = $3::timestamptz WHERE id = $4`,
            [resourceId, now, now, threadId],
          );
          await t.none(`UPDATE ${messagesTableName} SET "resourceId" = $1 WHERE thread_id = $2`, [
            resourceId,
            threadId,
          ]);

          return { ...normalized, resourceId, updatedAt: new Date(now) };
        });
      },
      {
        onRetry: (error, attempt, delay) => {
          this.logger?.warn?.(
            `updateThreadResourceId retry ${attempt} for ${threadId} after ${delay}ms: ${error.message}`,
          );
        },
      },
    ).catch(error => {
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'UPDATE_THREAD_RESOURCE_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId, resourceId },
        },
        error,
      );
    });

    return result;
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
    const params: any[] = [];
    let paramIdx = 1;
    const tableName = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });

    for (const inc of include) {
      const { id, withPreviousMessages = 0, withNextMessages = 0 } = inc;
      const resourceCondition = resourceId ? ` AND "resourceId" = $${paramIdx + 3}` : '';
      unionQueries.push(
        `
            SELECT * FROM (
              WITH target_thread AS (
                SELECT thread_id FROM ${tableName} WHERE id = $${paramIdx}${resourceCondition}
              ),
              ordered_messages AS (
                SELECT
                  *,
                  ROW_NUMBER() OVER (ORDER BY "createdAt" ASC) as row_num
                FROM ${tableName}
                WHERE thread_id = (SELECT thread_id FROM target_thread)${resourceCondition}
              )
              SELECT
                m.id,
                m.content,
                m.role,
                m.type,
                m."createdAt",
                m."createdAtZ",
                m.thread_id AS "threadId",
                m."resourceId"
              FROM ordered_messages m
              WHERE m.id = $${paramIdx}
              OR EXISTS (
                SELECT 1 FROM ordered_messages target
                WHERE target.id = $${paramIdx}
                AND (
                  (m.row_num < target.row_num AND m.row_num >= target.row_num - $${paramIdx + 1})
                  OR
                  (m.row_num > target.row_num AND m.row_num <= target.row_num + $${paramIdx + 2})
                )
              )
            ) AS query_${paramIdx}
            `,
      );
      params.push(id, withPreviousMessages, withNextMessages);
      paramIdx += 3;
      if (resourceId) {
        params.push(resourceId);
        paramIdx += 1;
      }
    }
    const finalQuery = unionQueries.join(' UNION ALL ') + ' ORDER BY "createdAt" ASC';
    const includedRows = await this.#db.client.manyOrNone<MessageRowFromDB>(finalQuery, params);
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
    const selectStatement = `SELECT id, content, role, type, "createdAt", "createdAtZ", thread_id AS "threadId", "resourceId"`;

    try {
      const tableName = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
      const query = `
        ${selectStatement} FROM ${tableName}
        WHERE id IN (${inPlaceholders(messageIds.length)})
        ORDER BY "createdAt" DESC
      `;
      const resultRows = await this.#db.client.manyOrNone<MessageRowFromDB>(query, messageIds);

      const list = new MessageList().add(
        resultRows.map(row => this.parseRow(row)) as (MastraMessageV1 | MastraDBMessage)[],
        'memory',
      );
      return { messages: list.get.all.db() };
    } catch (error) {
      const mastraError = new MastraError(
        {
          id: createStorageErrorId('DSQL', 'LIST_MESSAGES_BY_ID', 'FAILED'),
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

  public async listMessages(args: StorageListMessagesInput): Promise<StorageListMessagesOutput> {
    const { threadId, resourceId, include, filter, perPage: perPageInput, page = 0, orderBy } = args;

    const threadIds = (Array.isArray(threadId) ? threadId : [threadId]).filter(
      (id): id is string => typeof id === 'string',
    );

    if (threadIds.length === 0 || threadIds.some(id => !id.trim())) {
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'LIST_MESSAGES', 'INVALID_THREAD_ID'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { threadId: Array.isArray(threadId) ? String(threadId) : String(threadId) },
        },
        new Error('threadId must be a non-empty string or array of non-empty strings'),
      );
    }

    if (page < 0) {
      throw new MastraError({
        id: createStorageErrorId('DSQL', 'LIST_MESSAGES', 'INVALID_PAGE'),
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
      const orderByStatement = `ORDER BY "${field}" ${direction}`;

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
        const operator = filter.dateRange.startExclusive ? '>' : '>=';
        conditions.push(`"createdAtZ" ${operator} $${paramIndex++}::timestamptz`);
        queryParams.push(filter.dateRange.start);
      }

      if (filter?.dateRange?.end) {
        const operator = filter.dateRange.endExclusive ? '<' : '<=';
        conditions.push(`"createdAtZ" ${operator} $${paramIndex++}::timestamptz`);
        queryParams.push(filter.dateRange.end);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      let total: number;
      let messages: MessageRowFromDB[];
      if (metadataFilter) {
        const rows = await this.#db.client.manyOrNone<MessageRowFromDB>(
          `${selectStatement} FROM ${tableName} ${whereClause} ${orderByStatement}`,
          queryParams,
        );
        const filteredRows = (rows || []).filter(row =>
          storageMessageMatchesMetadataFilter(row.content, metadataFilter),
        );
        total = filteredRows.length;
        messages = perPageInput === false ? filteredRows : filteredRows.slice(offset, offset + perPage);
      } else {
        const countResult = await this.#db.client.one(`SELECT COUNT(*) FROM ${tableName} ${whereClause}`, queryParams);
        total = parseInt(countResult.count, 10);
        const limitValue = perPageInput === false ? total : perPage;
        const dataQuery = `${selectStatement} FROM ${tableName} ${whereClause} ${orderByStatement} LIMIT $${paramIndex++} OFFSET $${paramIndex++}`;
        const rows = await this.#db.client.manyOrNone<MessageRowFromDB>(dataQuery, [
          ...queryParams,
          limitValue,
          offset,
        ]);
        messages = [...(rows || [])];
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
        const includeMessages = await this._getIncludedMessages({ include, resourceId });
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
      let finalMessages = list.get.all.db();

      finalMessages = finalMessages.sort((a, b) => {
        const aValue = field === 'createdAt' ? new Date(a.createdAt).getTime() : (a as any)[field];
        const bValue = field === 'createdAt' ? new Date(b.createdAt).getTime() : (b as any)[field];

        if (aValue == null && bValue == null) return a.id.localeCompare(b.id);
        if (aValue == null) return 1;
        if (bValue == null) return -1;

        if (aValue === bValue) {
          return a.id.localeCompare(b.id);
        }

        if (typeof aValue === 'number' && typeof bValue === 'number') {
          return direction === 'ASC' ? aValue - bValue : bValue - aValue;
        }
        return direction === 'ASC'
          ? String(aValue).localeCompare(String(bValue))
          : String(bValue).localeCompare(String(aValue));
      });

      const threadIdSet = new Set(threadIds);
      const returnedThreadMessageIds = new Set(
        finalMessages.filter(m => m.threadId && threadIdSet.has(m.threadId)).map(m => m.id),
      );
      const allThreadMessagesReturned = returnedThreadMessageIds.size >= total;
      const hasMore = metadataFilter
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
          id: createStorageErrorId('DSQL', 'LIST_MESSAGES', 'FAILED'),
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

  async saveMessages({
    messages,
    fence: explicitFence,
  }: {
    messages: MastraDBMessage[];
    fence?: RunFence;
  }): Promise<{ messages: MastraDBMessage[] }> {
    if (messages.length === 0) return { messages: [] };

    const threadId = messages[0]?.threadId;
    if (!threadId) {
      throw new MastraError({
        id: createStorageErrorId('DSQL', 'SAVE_MESSAGES', 'FAILED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: `Thread ID is required`,
      });
    }

    const thread = await this.getThreadById({ threadId });
    if (!thread) {
      throw new MastraError({
        id: createStorageErrorId('DSQL', 'SAVE_MESSAGES', 'FAILED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: `Thread ${threadId} not found`,
        details: {
          threadId,
        },
      });
    }

    const tableName = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
    const threadTableName = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });

    const fence = resolveRunFence(this, explicitFence);

    await withRetry(
      async () => {
        await this.#db.client.tx(async t => {
          if (fence) await assertRunFence(t, this.#runFencesTable(), fence, 'saveMessages');
          const messageInserts = messages.map(message => {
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
            const createdAtIso = message.createdAt
              ? new Date(message.createdAt).toISOString()
              : new Date().toISOString();
            return t.none(
              `INSERT INTO ${tableName} (id, thread_id, content, "createdAt", "createdAtZ", role, type, "resourceId") 
               VALUES ($1, $2, $3, $4::timestamp, $5::timestamptz, $6, $7, $8)
               ON CONFLICT (id) DO UPDATE SET
                thread_id = EXCLUDED.thread_id,
                content = EXCLUDED.content,
                role = EXCLUDED.role,
                type = EXCLUDED.type,
                "resourceId" = EXCLUDED."resourceId"`,
              [
                message.id,
                message.threadId,
                typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
                createdAtIso,
                createdAtIso,
                message.role,
                message.type || 'v2',
                message.resourceId,
              ],
            );
          });

          const nowIso = new Date().toISOString();
          const threadUpdate = t.none(
            `UPDATE ${threadTableName} 
                          SET 
                              "updatedAt" = $1::timestamp,
                              "updatedAtZ" = $2::timestamptz
                          WHERE id = $3
                      `,
            [nowIso, nowIso, threadId],
          );

          await Promise.all([...messageInserts, threadUpdate]);
        });
      },
      {
        onRetry: (error, attempt, delay) => {
          this.logger?.warn?.(
            `saveMessages retry ${attempt} for thread ${threadId} after ${delay}ms: ${error.message}`,
          );
        },
      },
    ).catch(error => {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'SAVE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            threadId,
          },
        },
        error,
      );
    });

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

    const fence = resolveRunFence(this, explicitFence);

    const messageIds = messages.map(m => m.id);

    const selectQuery = `SELECT id, content, role, type, "createdAt", "createdAtZ", thread_id AS "threadId", "resourceId" FROM ${getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) })} WHERE id IN (${inPlaceholders(messageIds.length)})`;

    const existingMessagesDb = await this.#db.client.manyOrNone(selectQuery, messageIds);

    if (existingMessagesDb.length === 0) {
      return [];
    }

    const existingMessages: MastraDBMessage[] = existingMessagesDb.map(msg => {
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

    await withRetry(
      async () => {
        await this.#db.client.tx(async t => {
          if (fence) await assertRunFence(t, this.#runFencesTable(), fence, 'updateMessages');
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
        });
      },
      {
        onRetry: (error, attempt, delay) => {
          this.logger?.warn?.(
            `updateMessages retry ${attempt} for ${messageIds.length} messages after ${delay}ms: ${error.message}`,
          );
        },
      },
    ).catch(error => {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'UPDATE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            messageIdsLength: messageIds.length,
          },
        },
        error,
      );
    });

    // Re-fetch to return the fully updated messages
    const updatedMessages = await this.#db.client.manyOrNone<MessageRowFromDB>(selectQuery, messageIds);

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
    const messageTableName = getTableName({ indexName: TABLE_MESSAGES, schemaName: getSchemaName(this.#schema) });
    const threadTableName = getTableName({ indexName: TABLE_THREADS, schemaName: getSchemaName(this.#schema) });

    await withRetry(
      async () => {
        await this.#db.client.tx(async t => {
          if (fence) await assertRunFence(t, this.#runFencesTable(), fence, 'deleteMessages');
          const placeholders = messageIds.map((_, idx) => `$${idx + 1}`).join(',');
          const messages = await t.manyOrNone(
            `SELECT DISTINCT thread_id FROM ${messageTableName} WHERE id IN (${placeholders})`,
            messageIds,
          );

          const threadIds = messages?.map(msg => msg.thread_id).filter(Boolean) || [];

          await t.none(`DELETE FROM ${messageTableName} WHERE id IN (${placeholders})`, messageIds);

          if (threadIds.length > 0) {
            const updatePromises = threadIds.map(threadId =>
              t.none(`UPDATE ${threadTableName} SET "updatedAt" = NOW(), "updatedAtZ" = NOW() WHERE id = $1`, [
                threadId,
              ]),
            );
            await Promise.all(updatePromises);
          }
        });
      },
      {
        onRetry: (error, attempt, delay) => {
          this.logger?.warn?.(
            `deleteMessages retry ${attempt} for ${messageIds.length} messages after ${delay}ms: ${error.message}`,
          );
        },
      },
    ).catch(error => {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'DELETE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { messageIds: messageIds.join(', ') },
        },
        error,
      );
    });
  }

  async getResourceById({ resourceId }: { resourceId: string }): Promise<StorageResourceType | null> {
    try {
      const tableName = getTableName({ indexName: TABLE_RESOURCES, schemaName: getSchemaName(this.#schema) });
      const result = await this.#db.client.oneOrNone<StorageResourceType & { createdAtZ: Date; updatedAtZ: Date }>(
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
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'GET_RESOURCE_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { resourceId },
        },
        error,
      );
    }
  }

  async saveResource({ resource }: { resource: StorageResourceType }): Promise<StorageResourceType> {
    await this.#db.insert({
      tableName: TABLE_RESOURCES,
      record: {
        ...resource,
        metadata: JSON.stringify(resource.metadata),
        createdAt: toUtcISOString(resource.createdAt),
        updatedAt: toUtcISOString(resource.updatedAt),
      },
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
    const tableName = getTableName({ indexName: TABLE_RESOURCES, schemaName: getSchemaName(this.#schema) });

    const { result } = await withRetry(
      // Read and write in the same fenced scope so a fenced update cannot
      // merge a resource read before a newer owner's write.
      () =>
        this.#fenced(fence, 'updateResource', async q => {
          const row = await q.oneOrNone<StorageResourceType & { createdAtZ: Date; updatedAtZ: Date }>(
            `SELECT * FROM ${tableName} WHERE id = $1`,
            [resourceId],
          );

          if (!row) {
            const now = new Date();
            const newResource: StorageResourceType = {
              id: resourceId,
              workingMemory,
              metadata: metadata || {},
              createdAt: now,
              updatedAt: now,
            };
            const nowIso = now.toISOString();
            await q.none(
              `INSERT INTO ${tableName} (id, "workingMemory", metadata, "createdAt", "createdAtZ", "updatedAt", "updatedAtZ")
               VALUES ($1, $2, $3, $4, $5, $6, $7)`,
              [resourceId, workingMemory ?? null, JSON.stringify(newResource.metadata), nowIso, nowIso, nowIso, nowIso],
            );
            return newResource;
          }

          const existingResource: StorageResourceType = {
            id: row.id,
            createdAt: row.createdAtZ || row.createdAt,
            updatedAt: row.updatedAtZ || row.updatedAt,
            workingMemory: row.workingMemory,
            metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata,
          };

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
          const values: any[] = [];
          let paramIndex = 1;

          if (workingMemory !== undefined) {
            updates.push(`"workingMemory" = $${paramIndex}`);
            values.push(workingMemory);
            paramIndex++;
          }

          if (metadata) {
            updates.push(`metadata = $${paramIndex}`);
            values.push(JSON.stringify(updatedResource.metadata));
            paramIndex++;
          }

          updates.push(`"updatedAt" = $${paramIndex}`);
          values.push(updatedResource.updatedAt.toISOString());
          paramIndex++;
          updates.push(`"updatedAtZ" = $${paramIndex}`);
          values.push(updatedResource.updatedAt.toISOString());
          paramIndex++;

          values.push(resourceId);

          await q.none(`UPDATE ${tableName} SET ${updates.join(', ')} WHERE id = $${paramIndex}`, values);

          return updatedResource;
        }),
      {
        onRetry: (error, attempt, delay) => {
          this.logger?.warn?.(`updateResource retry ${attempt} for ${resourceId} after ${delay}ms: ${error.message}`);
        },
      },
    ).catch(error => {
      // Re-throw MastraErrors as-is
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'UPDATE_RESOURCE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            resourceId,
          },
        },
        error,
      );
    });

    return result;
  }
}
