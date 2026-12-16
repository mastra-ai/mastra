import type { ClickHouseClient } from '@clickhouse/client';
import { MessageList } from '@mastra/core/agent';
import type { MastraMessageContentV2 } from '@mastra/core/agent';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { MastraMessageV1, MastraDBMessage, StorageThreadType } from '@mastra/core/memory';
import type {
  StorageResourceType,
  StorageListMessagesInput,
  StorageListMessagesOutput,
  StorageListThreadsInput,
  StorageListThreadsOutput,
  StorageMetadataFilter,
} from '@mastra/core/storage';
import {
  createStorageErrorId,
  MemoryStorage,
  normalizePerPage,
  calculatePagination,
  validateStorageMetadataFilter,
  TABLE_MESSAGES,
  TABLE_RESOURCES,
  TABLE_THREADS,
  TABLE_SCHEMAS,
} from '@mastra/core/storage';
import { ClickhouseDB, resolveClickhouseConfig } from '../../db';
import type { ClickhouseDomainConfig } from '../../db';
import { transformRow, transformRows } from '../../db/utils';

/**
 * Serialize metadata object to JSON string for storage in ClickHouse.
 * Ensures we always store valid JSON, defaulting to '{}' for null/undefined.
 */
function serializeMetadata(metadata: Record<string, unknown> | undefined): string {
  if (!metadata || Object.keys(metadata).length === 0) {
    return '{}';
  }
  return JSON.stringify(metadata);
}

/**
 * Parse metadata JSON string from ClickHouse back to object.
 * Handles empty strings and malformed JSON gracefully.
 */
function parseMetadata(metadata: unknown): Record<string, unknown> {
  if (!metadata) return {};
  if (typeof metadata === 'object') return metadata as Record<string, unknown>;
  if (typeof metadata !== 'string') return {};

  const trimmed = metadata.trim();
  if (trimmed === '' || trimmed === 'null') return {};

  try {
    return JSON.parse(trimmed);
  } catch {
    return {};
  }
}

function appendClickhouseMessageMetadataFilter(
  query: string,
  params: Record<string, unknown>,
  metadataFilter: StorageMetadataFilter | undefined,
): string {
  if (!metadataFilter) return query;

  let nextQuery = query;
  Object.entries(metadataFilter).forEach(([key, value], index) => {
    const keyParam = `metadataKey${index}`;
    params[keyParam] = key;
    nextQuery += ` AND isValidJSON(content) AND JSONHas(content, 'metadata') AND JSONHas(JSONExtractRaw(content, 'metadata'), {${keyParam}:String})`;

    if (value === null) {
      nextQuery += ` AND JSONExtractRaw(content, 'metadata', {${keyParam}:String}) = 'null'`;
      return;
    }

    const valueParam = `metadataValue${index}`;
    params[valueParam] = JSON.stringify(value);
    nextQuery += ` AND JSONExtractRaw(content, 'metadata', {${keyParam}:String}) = {${valueParam}:String}`;
  });

  return nextQuery;
}

export class MemoryStorageClickhouse extends MemoryStorage {
  override readonly supportsPartialThreadUpdate = true;
  protected client: ClickHouseClient;
  #db: ClickhouseDB;
  constructor(config: ClickhouseDomainConfig) {
    super();
    const { client, ttl, replication } = resolveClickhouseConfig(config);
    this.client = client;
    this.#db = new ClickhouseDB({ client, ttl, replication });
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
    await this.#db.ensureSkipIndexes(TABLE_THREADS);
    await this.#db.ensureSkipIndexes(TABLE_MESSAGES);
    await this.#db.ensureSkipIndexes(TABLE_RESOURCES);
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.clearTable({ tableName: TABLE_MESSAGES });
    await this.#db.clearTable({ tableName: TABLE_RESOURCES });
    await this.#db.clearTable({ tableName: TABLE_THREADS });
  }

  async deleteMessages(messageIds: string[]): Promise<void> {
    if (!messageIds || messageIds.length === 0) return;

    try {
      // Get affected thread IDs before deleting
      const result = await this.client.query({
        query: `SELECT DISTINCT thread_id FROM ${TABLE_MESSAGES} WHERE id IN {messageIds:Array(String)}`,
        query_params: { messageIds },
        format: 'JSONEachRow',
      });
      const rows = (await result.json()) as Array<{ thread_id: string }>;
      const threadIds = rows.map(r => r.thread_id);

      // Delete messages
      await this.client.command({
        query: `DELETE FROM ${TABLE_MESSAGES} WHERE id IN {messageIds:Array(String)}`,
        query_params: { messageIds },
      });

      // Bump thread timestamps by inserting a newer version of each thread,
      // like every other thread write: threads is a ReplacingMergeTree and
      // reads take the newest row by updatedAt. An ALTER TABLE ... UPDATE
      // mutation would rewrite whole data parts (often forbidden on managed
      // deployments) and stamp the SAME updatedAt on every stored version,
      // making the "latest" row ambiguous until parts merge (#25580).
      if (threadIds.length > 0) {
        const now = Date.now();
        const existingThreads = await this.getLatestThreads(threadIds);
        if (existingThreads.size > 0) {
          await this.client.insert({
            table: TABLE_THREADS,
            format: 'JSONEachRow',
            values: Array.from(existingThreads.values()).map(existingThread => ({
              id: existingThread.id,
              resourceId: existingThread.resourceId,
              title: existingThread.title,
              metadata: serializeMetadata(existingThread.metadata),
              createdAt: existingThread.createdAt,
              // Strictly newer than the version read, so the bump always wins.
              updatedAt: new Date(Math.max(now, new Date(existingThread.updatedAt).getTime() + 1))
                .toISOString()
                .replace('Z', ''),
            })),
            clickhouse_settings: {
              date_time_input_format: 'best_effort',
              use_client_time_zone: 1,
              output_format_json_quote_64bit_integers: 0,
            },
          });
        }
      }
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'DELETE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { count: messageIds.length },
        },
        error,
      );
    }
  }

  public async listMessagesById({ messageIds }: { messageIds: string[] }): Promise<{ messages: MastraDBMessage[] }> {
    if (messageIds.length === 0) return { messages: [] };

    try {
      const result = await this.client.query({
        query: `
        SELECT 
          id, 
          content, 
          role, 
          type,
          toDateTime64(createdAt, 3) as createdAt,
          thread_id AS "threadId",
          "resourceId"
        FROM "${TABLE_MESSAGES}"
        WHERE id IN {messageIds:Array(String)}
        ORDER BY "createdAt" DESC
        `,
        query_params: {
          messageIds,
        },
        clickhouse_settings: {
          // Allows to insert serialized JS Dates (such as '2023-12-06T10:54:48.000Z')
          date_time_input_format: 'best_effort',
          date_time_output_format: 'iso',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });

      const rows = await result.json();
      const messages: any[] = transformRows(rows.data);

      // Parse message content
      messages.forEach(message => {
        if (typeof message.content === 'string') {
          try {
            message.content = JSON.parse(message.content);
          } catch {
            // If parsing fails, leave as string
          }
        }
      });

      const list = new MessageList().add(messages as MastraMessageV1[] | MastraDBMessage[], 'memory');
      return { messages: list.get.all.db() };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'LIST_MESSAGES_BY_ID', 'FAILED'),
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
    const metadataFilter = validateStorageMetadataFilter(filter?.metadata);

    // Normalize threadId to array, coerce to strings, trim, and filter out empty/non-string values
    const rawThreadIds = Array.isArray(threadId) ? threadId : [threadId];
    const threadIds = rawThreadIds
      .filter(id => id !== undefined && id !== null)
      .map(id => (typeof id === 'string' ? id : String(id)).trim())
      .filter(id => id.length > 0);

    if (page < 0) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'LIST_MESSAGES', 'INVALID_PAGE'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { page },
        },
        new Error('page must be >= 0'),
      );
    }

    // Validate that we have at least one valid threadId
    if (threadIds.length === 0) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'LIST_MESSAGES', 'INVALID_THREAD_ID'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: Array.isArray(threadId) ? JSON.stringify(threadId) : String(threadId) },
        },
        new Error('threadId must be a non-empty string or array of non-empty strings'),
      );
    }

    const perPageForQuery = normalizePerPage(perPageInput, 40);
    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPageForQuery);

    try {
      // Step 1: Get paginated messages from the thread(s) first (without excluding included ones)
      // Build thread condition for single or multiple threads
      const threadCondition =
        threadIds.length === 1
          ? `thread_id = {threadId0:String}`
          : `thread_id IN (${threadIds.map((_, i) => `{threadId${i}:String}`).join(', ')})`;

      let dataQuery = `
        SELECT 
          id,
          content,
          role,
          type,
          toDateTime64(createdAt, 3) as createdAt,
          thread_id AS "threadId",
          resourceId
        FROM ${TABLE_MESSAGES}
        WHERE ${threadCondition}
      `;
      const dataParams: any = {};
      threadIds.forEach((tid, i) => {
        dataParams[`threadId${i}`] = tid;
      });

      if (resourceId) {
        dataQuery += ` AND resourceId = {resourceId:String}`;
        dataParams.resourceId = resourceId;
      }

      if (filter?.dateRange?.start) {
        const startDate =
          filter.dateRange.start instanceof Date
            ? filter.dateRange.start.toISOString()
            : new Date(filter.dateRange.start).toISOString();
        const startOp = filter.dateRange.startExclusive ? '>' : '>=';
        dataQuery += ` AND createdAt ${startOp} parseDateTime64BestEffort({fromDate:String}, 3)`;
        dataParams.fromDate = startDate;
      }

      if (filter?.dateRange?.end) {
        const endDate =
          filter.dateRange.end instanceof Date
            ? filter.dateRange.end.toISOString()
            : new Date(filter.dateRange.end).toISOString();
        const endOp = filter.dateRange.endExclusive ? '<' : '<=';
        dataQuery += ` AND createdAt ${endOp} parseDateTime64BestEffort({toDate:String}, 3)`;
        dataParams.toDate = endDate;
      }

      dataQuery = appendClickhouseMessageMetadataFilter(dataQuery, dataParams, metadataFilter);

      // Build ORDER BY clause
      const { field, direction } = this.parseOrderBy(orderBy, 'ASC');
      dataQuery += ` ORDER BY "${field}" ${direction}`;

      // When perPage is 0 with no includes, there's nothing to return.
      if (perPageForQuery === 0 && (!include || include.length === 0)) {
        return { messages: [], total: 0, page, perPage: perPageForResponse, hasMore: false };
      }

      // When perPage is 0, we only need included messages — skip data and COUNT queries
      if (perPageForQuery === 0 && include && include.length > 0) {
        const includeResult = await this._getIncludedMessages({ include, resourceId });
        const list = new MessageList().add(includeResult, 'memory');
        return {
          messages: this._sortMessages(list.get.all.db(), field, direction),
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      // Apply pagination
      if (perPageForResponse === false) {
        // Get all messages
      } else {
        dataQuery += ` LIMIT {limit:Int64} OFFSET {offset:Int64}`;
        dataParams.limit = perPageForQuery;
        dataParams.offset = offset;
      }

      const result = await this.client.query({
        query: dataQuery,
        query_params: dataParams,
        clickhouse_settings: {
          date_time_input_format: 'best_effort',
          date_time_output_format: 'iso',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });

      const rows = await result.json();
      const paginatedMessages = transformRows<MastraDBMessage>(rows.data);
      const paginatedCount = paginatedMessages.length;

      // Get total count
      let countQuery = `SELECT count() as total FROM ${TABLE_MESSAGES} WHERE ${threadCondition}`;
      const countParams: any = {};
      threadIds.forEach((tid, i) => {
        countParams[`threadId${i}`] = tid;
      });

      if (resourceId) {
        countQuery += ` AND resourceId = {resourceId:String}`;
        countParams.resourceId = resourceId;
      }

      if (filter?.dateRange?.start) {
        const startDate =
          filter.dateRange.start instanceof Date
            ? filter.dateRange.start.toISOString()
            : new Date(filter.dateRange.start).toISOString();
        const startOp = filter.dateRange.startExclusive ? '>' : '>=';
        countQuery += ` AND createdAt ${startOp} parseDateTime64BestEffort({fromDate:String}, 3)`;
        countParams.fromDate = startDate;
      }

      if (filter?.dateRange?.end) {
        const endDate =
          filter.dateRange.end instanceof Date
            ? filter.dateRange.end.toISOString()
            : new Date(filter.dateRange.end).toISOString();
        const endOp = filter.dateRange.endExclusive ? '<' : '<=';
        countQuery += ` AND createdAt ${endOp} parseDateTime64BestEffort({toDate:String}, 3)`;
        countParams.toDate = endDate;
      }

      countQuery = appendClickhouseMessageMetadataFilter(countQuery, countParams, metadataFilter);

      const countResult = await this.client.query({
        query: countQuery,
        query_params: countParams,
        clickhouse_settings: {
          date_time_input_format: 'best_effort',
          date_time_output_format: 'iso',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });
      const countData = await countResult.json();
      const total = (countData as any).data[0].total;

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
      const messageIds = new Set(paginatedMessages.map((m: MastraDBMessage) => m.id));

      if (include && include.length > 0) {
        const includeMessages = await this._getIncludedMessages({ include, resourceId });

        // Deduplicate: only add messages that aren't already in the paginated results
        for (const includeMsg of includeMessages) {
          if (!messageIds.has(includeMsg.id)) {
            paginatedMessages.push(includeMsg);
            messageIds.add(includeMsg.id);
          }
        }
      }

      // Use MessageList for proper deduplication and format conversion to V2
      const list = new MessageList().add(paginatedMessages, 'memory');
      const finalMessages = this._sortMessages(list.get.all.db(), field, direction);

      const threadIdSet = new Set(threadIds);
      const returnedThreadMessageIds = new Set(
        finalMessages.filter(m => m.threadId && threadIdSet.has(m.threadId)).map(m => m.id),
      );
      const allThreadMessagesReturned = returnedThreadMessageIds.size >= total;
      const hasMore =
        metadataFilter && perPageForResponse !== false
          ? offset + paginatedCount < total
          : perPageForResponse === false
            ? false
            : allThreadMessagesReturned
              ? false
              : offset + paginatedCount < total;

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
          id: createStorageErrorId('CLICKHOUSE', 'LIST_MESSAGES', 'FAILED'),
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

  private _sortMessages(messages: MastraDBMessage[], field: string, direction: string): MastraDBMessage[] {
    return messages.sort((a, b) => {
      const isDateField = field === 'createdAt' || field === 'updatedAt';
      const aValue = isDateField ? new Date((a as any)[field]).getTime() : (a as any)[field];
      const bValue = isDateField ? new Date((b as any)[field]).getTime() : (b as any)[field];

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
  }): Promise<MastraDBMessage[]> {
    if (!include || include.length === 0) return [];

    // Phase 1: Batch-fetch metadata (id, thread_id, createdAt) for all target messages.
    const targetIds = include.map(inc => inc.id).filter(Boolean);
    if (targetIds.length === 0) return [];

    const { messages: targetDocs } = await this.listMessagesById({ messageIds: targetIds });
    const scopedTargetDocs = resourceId ? targetDocs.filter((msg: any) => msg.resourceId === resourceId) : targetDocs;
    const targetMap = new Map(
      scopedTargetDocs.map((msg: any) => [msg.id, { threadId: msg.threadId, createdAt: msg.createdAt }]),
    );
    const resourceCondition = resourceId ? ` AND "resourceId" = {var_resource:String}` : '';

    // Phase 2: Build cursor-based subqueries using materialized constants from Phase 1.
    // Uses createdAt range + LIMIT instead of ROW_NUMBER() windowing to avoid full thread scans.
    const unionQueries: string[] = [];
    const params: Record<string, any> = {};
    let paramIdx = 1;

    for (const inc of include) {
      const { id, withPreviousMessages = 0, withNextMessages = 0 } = inc;
      const target = targetMap.get(id);
      if (!target) continue;

      // Fetch the target message itself plus previous messages.
      const threadParam = `var_thread_${paramIdx}`;
      const createdAtParam = `var_createdAt_${paramIdx}`;
      const limitParam = `var_limit_${paramIdx}`;
      unionQueries.push(`
        SELECT id, content, role, type, "createdAt", thread_id AS "threadId", "resourceId"
        FROM "${TABLE_MESSAGES}"
        WHERE thread_id = {${threadParam}:String}
          AND createdAt <= parseDateTime64BestEffort({${createdAtParam}:String}, 3)${resourceCondition}
        ORDER BY createdAt DESC, id DESC
        LIMIT {${limitParam}:Int64}
      `);
      params[threadParam] = target.threadId;
      params[createdAtParam] = target.createdAt;
      params[limitParam] = withPreviousMessages + 1;
      paramIdx++;

      // Fetch messages after the target (only if requested)
      if (withNextMessages > 0) {
        const threadParam2 = `var_thread_${paramIdx}`;
        const createdAtParam2 = `var_createdAt_${paramIdx}`;
        const limitParam2 = `var_limit_${paramIdx}`;
        unionQueries.push(`
          SELECT id, content, role, type, "createdAt", thread_id AS "threadId", "resourceId"
          FROM "${TABLE_MESSAGES}"
          WHERE thread_id = {${threadParam2}:String}
            AND createdAt > parseDateTime64BestEffort({${createdAtParam2}:String}, 3)${resourceCondition}
          ORDER BY createdAt ASC, id ASC
          LIMIT {${limitParam2}:Int64}
        `);
        params[threadParam2] = target.threadId;
        params[createdAtParam2] = target.createdAt;
        params[limitParam2] = withNextMessages;
        paramIdx++;
      }
    }

    if (unionQueries.length === 0) return [];

    if (resourceId) {
      params.var_resource = resourceId;
    }

    // ClickHouse applies ORDER BY/LIMIT to individual UNION ALL members,
    // so wrap in a subquery to sort the combined result.
    let finalQuery: string;
    if (unionQueries.length === 1) {
      finalQuery = unionQueries[0]!;
    } else {
      finalQuery = `SELECT * FROM (${unionQueries.join(' UNION ALL ')}) ORDER BY "createdAt" ASC, id ASC`;
    }

    const includeResult = await this.client.query({
      query: finalQuery,
      query_params: params,
      clickhouse_settings: {
        date_time_input_format: 'best_effort',
        date_time_output_format: 'iso',
        use_client_time_zone: 1,
        output_format_json_quote_64bit_integers: 0,
      },
    });

    const includeRows = await includeResult.json();

    // Deduplicate results (messages may appear in multiple context windows)
    const seen = new Set<string>();
    return transformRows<MastraDBMessage>(includeRows.data).filter(row => {
      if (seen.has(row.id)) return false;
      seen.add(row.id);
      return true;
    });
  }

  async saveMessages(args: { messages: MastraDBMessage[] }): Promise<{ messages: MastraDBMessage[] }> {
    const { messages } = args;
    if (messages.length === 0) return { messages };

    for (const message of messages) {
      if (!message.resourceId) {
        throw new Error('Resource ID is required');
      }

      if (!message.threadId) {
        throw new Error('Thread ID is required');
      }
    }

    // One lookup for every distinct thread in the batch instead of two per message.
    const threadIdSet = await this.getLatestThreads([...new Set(messages.map(m => m.threadId!))]);
    for (const message of messages) {
      if (!threadIdSet.has(message.threadId!)) {
        throw new Error(`Thread ${message.threadId} not found`);
      }
    }

    try {
      // Clickhouse's MergeTree engine does not support native upserts or unique constraints on (id, thread_id).
      // Note: We cannot switch to ReplacingMergeTree without a schema migration,
      // as it would require altering the table engine.
      // To ensure correct upsert behavior, we first fetch existing (id, thread_id) pairs for the incoming messages.
      const existingResult = await this.client.query({
        query: `SELECT id, thread_id FROM ${TABLE_MESSAGES} WHERE id IN ({ids:Array(String)})`,
        query_params: {
          ids: messages.map(m => m.id),
        },
        clickhouse_settings: {
          // Allows to insert serialized JS Dates (such as '2023-12-06T10:54:48.000Z')
          date_time_input_format: 'best_effort',
          date_time_output_format: 'iso',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
        format: 'JSONEachRow',
      });
      const existingRows: Array<{ id: string; thread_id: string }> = await existingResult.json();

      const existingSet = new Set(existingRows.map(row => `${row.id}::${row.thread_id}`));

      // Partition the batch into different operations:
      // 1. New messages (insert)
      // 2. Existing messages with same (id, threadId) (update)
      // 3. Messages with same id but different threadId (delete old + insert new)
      const toInsert = messages.filter(m => !existingSet.has(`${m.id}::${m.threadId}`));
      const toUpdate = messages.filter(m => existingSet.has(`${m.id}::${m.threadId}`));

      // Find messages that need to be moved (same id, different threadId)
      const toMove = messages.filter(m => {
        const existingRow = existingRows.find(row => row.id === m.id);
        return existingRow && existingRow.thread_id !== m.threadId;
      });

      // Delete old messages that are being moved
      const deletePromises = toMove.map(message => {
        const existingRow = existingRows.find(row => row.id === message.id);
        if (!existingRow) return Promise.resolve();

        return this.client.command({
          query: `DELETE FROM ${TABLE_MESSAGES} WHERE id = {var_id:String} AND thread_id = {var_old_thread_id:String}`,
          query_params: {
            var_id: message.id,
            var_old_thread_id: existingRow.thread_id,
          },
          clickhouse_settings: {
            date_time_input_format: 'best_effort',
            use_client_time_zone: 1,
            output_format_json_quote_64bit_integers: 0,
          },
        });
      });

      const updatePromises = toUpdate.map(message =>
        this.client.command({
          query: `
      ALTER TABLE ${TABLE_MESSAGES}
      UPDATE content = {var_content:String}, role = {var_role:String}, type = {var_type:String}, resourceId = {var_resourceId:String}
      WHERE id = {var_id:String} AND thread_id = {var_thread_id:String}
    `,
          query_params: {
            var_content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
            var_role: message.role,
            var_type: message.type || 'v2',
            var_resourceId: message.resourceId,
            var_id: message.id,
            var_thread_id: message.threadId,
          },
          clickhouse_settings: {
            // Allows to insert serialized JS Dates (such as '2023-12-06T10:54:48.000Z')
            date_time_input_format: 'best_effort',
            use_client_time_zone: 1,
            output_format_json_quote_64bit_integers: 0,
          },
        }),
      );

      // Execute message operations and thread update in parallel for better performance
      await Promise.all([
        // Insert new messages (including moved messages)
        this.client.insert({
          table: TABLE_MESSAGES,
          format: 'JSONEachRow',
          values: toInsert.map(message => ({
            id: message.id,
            thread_id: message.threadId,
            resourceId: message.resourceId,
            content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
            createdAt: message.createdAt.toISOString(),
            role: message.role,
            type: message.type || 'v2',
          })),
          clickhouse_settings: {
            // Allows to insert serialized JS Dates (such as '2023-12-06T10:54:48.000Z')
            date_time_input_format: 'best_effort',
            use_client_time_zone: 1,
            output_format_json_quote_64bit_integers: 0,
          },
        }),
        ...updatePromises,
        ...deletePromises,
        // Update thread's updatedAt timestamp
        this.client.insert({
          table: TABLE_THREADS,
          format: 'JSONEachRow',
          values: Array.from(threadIdSet.values()).map(thread => ({
            id: thread.id,
            resourceId: thread.resourceId,
            title: thread.title,
            metadata: serializeMetadata(thread.metadata),
            createdAt: thread.createdAt,
            updatedAt: new Date().toISOString(),
          })),
          clickhouse_settings: {
            date_time_input_format: 'best_effort',
            use_client_time_zone: 1,
            output_format_json_quote_64bit_integers: 0,
          },
        }),
      ]);

      const list = new MessageList().add(messages as MastraMessageV1[] | MastraDBMessage[], 'memory');

      return { messages: list.get.all.db() };
    } catch (error: any) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'SAVE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  /** Newest version of each requested thread, keyed by id. Missing threads are absent. */
  private async getLatestThreads(threadIds: string[]): Promise<Map<string, StorageThreadType>> {
    const result = await this.client.query({
      query: `SELECT
          id,
          "resourceId",
          title,
          metadata,
          toDateTime64(createdAt, 3) as createdAt,
          toDateTime64(updatedAt, 3) as updatedAt
        FROM "${TABLE_THREADS}"
        WHERE id IN {threadIds:Array(String)}
        ORDER BY updatedAt DESC
        LIMIT 1 BY id`,
      query_params: { threadIds },
      clickhouse_settings: {
        date_time_input_format: 'best_effort',
        date_time_output_format: 'iso',
        use_client_time_zone: 1,
        output_format_json_quote_64bit_integers: 0,
      },
    });

    const rows = await result.json();
    const threads = new Map<string, StorageThreadType>();
    for (const row of rows.data) {
      const thread = transformRow(row) as StorageThreadType;
      threads.set(thread.id, { ...thread, metadata: parseMetadata(thread.metadata) });
    }
    return threads;
  }

  async getThreadById({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId?: string;
  }): Promise<StorageThreadType | null> {
    try {
      const result = await this.client.query({
        query: `SELECT 
          id,
          "resourceId",
          title,
          metadata,
          toDateTime64(createdAt, 3) as createdAt,
          toDateTime64(updatedAt, 3) as updatedAt
        FROM "${TABLE_THREADS}"
        WHERE id = {var_id:String}
        ORDER BY updatedAt DESC
        LIMIT 1`,
        query_params: { var_id: threadId },
        clickhouse_settings: {
          // Allows to insert serialized JS Dates (such as '2023-12-06T10:54:48.000Z')
          date_time_input_format: 'best_effort',
          date_time_output_format: 'iso',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });

      const rows = await result.json();
      const thread = transformRow(rows.data[0]) as StorageThreadType;

      if (!thread || (resourceId !== undefined && thread.resourceId !== resourceId)) {
        return null;
      }

      return {
        ...thread,
        metadata: parseMetadata(thread.metadata),
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt,
      };
    } catch (error: any) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'GET_THREAD_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId },
        },
        error,
      );
    }
  }

  async saveThread({ thread }: { thread: StorageThreadType }): Promise<StorageThreadType> {
    try {
      // ClickHouse's ReplacingMergeTree may create duplicate rows until background merges run
      // We handle this by always querying for the newest row (ORDER BY updatedAt DESC LIMIT 1)
      await this.client.insert({
        table: TABLE_THREADS,
        values: [
          {
            ...thread,
            metadata: serializeMetadata(thread.metadata),
            createdAt: thread.createdAt.toISOString(),
            updatedAt: thread.updatedAt.toISOString(),
          },
        ],
        format: 'JSONEachRow',
        clickhouse_settings: {
          // Allows to insert serialized JS Dates (such as '2023-12-06T10:54:48.000Z')
          date_time_input_format: 'best_effort',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });

      return thread;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'SAVE_THREAD', 'FAILED'),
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
  }: {
    id: string;
    title?: string;
    metadata?: Record<string, unknown>;
  }): Promise<StorageThreadType> {
    try {
      // First get the existing thread to merge metadata
      const existingThread = await this.getThreadById({ threadId: id });
      if (!existingThread) {
        throw new Error(`Thread ${id} not found`);
      }

      // Merge the existing metadata with the new metadata
      const mergedMetadata = {
        ...existingThread.metadata,
        ...metadata,
      };

      const updatedThread = {
        ...existingThread,
        title: title ?? existingThread.title,
        metadata: mergedMetadata,
        updatedAt: new Date(),
      };

      await this.client.insert({
        table: TABLE_THREADS,
        format: 'JSONEachRow',
        values: [
          {
            id: updatedThread.id,
            resourceId: updatedThread.resourceId,
            title: updatedThread.title,
            metadata: serializeMetadata(updatedThread.metadata),
            createdAt: updatedThread.createdAt,
            updatedAt: updatedThread.updatedAt.toISOString(),
          },
        ],
        clickhouse_settings: {
          date_time_input_format: 'best_effort',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });

      return updatedThread;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'UPDATE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: id, title: title ?? null },
        },
        error,
      );
    }
  }

  async deleteThread({ threadId }: { threadId: string }): Promise<void> {
    try {
      // First delete all messages associated with this thread
      await this.client.command({
        query: `DELETE FROM "${TABLE_MESSAGES}" WHERE thread_id = {var_thread_id:String};`,
        query_params: { var_thread_id: threadId },
        clickhouse_settings: {
          output_format_json_quote_64bit_integers: 0,
        },
      });

      // Then delete the thread
      await this.client.command({
        query: `DELETE FROM "${TABLE_THREADS}" WHERE id = {var_id:String};`,
        query_params: { var_id: threadId },
        clickhouse_settings: {
          output_format_json_quote_64bit_integers: 0,
        },
      });
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'DELETE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId },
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
          id: createStorageErrorId('CLICKHOUSE', 'LIST_THREADS', 'INVALID_PAGE'),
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
          id: createStorageErrorId('CLICKHOUSE', 'LIST_THREADS', 'INVALID_METADATA_KEY'),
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
      // Build WHERE clauses
      const whereClauses: string[] = [];
      const queryParams: Record<string, any> = {};

      if (filter?.resourceId) {
        whereClauses.push('resourceId = {resourceId:String}');
        queryParams.resourceId = filter.resourceId;
      }

      // Keys are validated above to prevent SQL injection
      if (filter?.metadata && Object.keys(filter.metadata).length > 0) {
        let metadataIndex = 0;
        for (const [key, value] of Object.entries(filter.metadata)) {
          const paramName = `metadata${metadataIndex}`;
          // Use JSONExtractRaw to compare exact JSON representation
          whereClauses.push(`JSONExtractRaw(metadata, '${key}') = {${paramName}:String}`);
          queryParams[paramName] = JSON.stringify(value);
          metadataIndex++;
        }
      }

      // Newest version of each thread. Filters must apply to that version, and
      // ClickHouse cannot push them through LIMIT 1 BY, so a resourceId filter
      // first narrows to thread ids that ever had that resource (a superset of
      // the threads whose newest version matches). The outer WHERE is exact.
      const idScope = filter?.resourceId
        ? `WHERE id IN (SELECT id FROM ${TABLE_THREADS} WHERE resourceId = {resourceId:String})`
        : '';
      const latestThreads = `
        latest_threads AS (
          SELECT
            id,
            resourceId,
            title,
            metadata,
            toDateTime64(createdAt, 3) as createdAt,
            toDateTime64(updatedAt, 3) as updatedAt
          FROM ${TABLE_THREADS}
          ${idScope}
          ORDER BY updatedAt DESC
          LIMIT 1 BY id
        )`;
      const latestWhere = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

      const countResult = await this.client.query({
        query: `
          WITH ${latestThreads}
          SELECT count(*) as total
          FROM latest_threads
          ${latestWhere}
        `,
        query_params: queryParams,
        clickhouse_settings: {
          date_time_input_format: 'best_effort',
          date_time_output_format: 'iso',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });
      const countData = await countResult.json();
      const total = (countData as any).data[0].total;

      if (total === 0) {
        return {
          threads: [],
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      const dataResult = await this.client.query({
        query: `
              WITH ${latestThreads}
              SELECT
                id,
                resourceId,
                title,
                metadata,
                createdAt,
                updatedAt
              FROM latest_threads
              ${latestWhere}
              ORDER BY "${field}" ${direction === 'DESC' ? 'DESC' : 'ASC'}
              LIMIT {perPage:Int64} OFFSET {offset:Int64}
            `,
        query_params: {
          ...queryParams,
          perPage: perPage,
          offset: offset,
        },
        clickhouse_settings: {
          date_time_input_format: 'best_effort',
          date_time_output_format: 'iso',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });

      const rows = await dataResult.json();
      const threads = transformRows<StorageThreadType>(rows.data).map(thread => ({
        ...thread,
        metadata: parseMetadata(thread.metadata),
      }));

      return {
        threads,
        total,
        page,
        perPage: perPageForResponse,
        hasMore: offset + perPage < total,
      };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'LIST_THREADS', 'FAILED'),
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
    }
  }

  async updateMessages(args: {
    messages: (Partial<Omit<MastraDBMessage, 'createdAt'>> & {
      id: string;
      threadId?: string;
      content?: { metadata?: MastraMessageContentV2['metadata']; content?: MastraMessageContentV2['content'] };
    })[];
  }): Promise<MastraDBMessage[]> {
    const { messages } = args;

    if (messages.length === 0) {
      return [];
    }

    try {
      const messageIds = messages.map(m => m.id);
      const updatesById = new Map<string, (typeof messages)[number]>();
      for (const message of messages) {
        if (!updatesById.has(message.id)) updatesById.set(message.id, message);
      }

      // Get existing messages. One Array(String) parameter: one parameter per ID
      // exceeds ClickHouse's HTTP form field limit on large batches.
      const existingResult = await this.client.query({
        query: `SELECT id, content, role, type, "createdAt", thread_id AS "threadId", "resourceId" FROM ${TABLE_MESSAGES} WHERE id IN {messageIds:Array(String)}`,
        query_params: { messageIds },
        clickhouse_settings: {
          date_time_input_format: 'best_effort',
          date_time_output_format: 'iso',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });

      const existingRows = await existingResult.json();
      const existingMessages = transformRows<MastraDBMessage>(existingRows.data);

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
      const updatePromises: Promise<any>[] = [];
      // Merged content written per message, so the verify step compares against what was
      // actually written rather than the caller's partial update.
      const writtenContent = new Map<string, string>();

      for (const existingMessage of parsedExistingMessages) {
        const updatePayload = updatesById.get(existingMessage.id);
        if (!updatePayload) continue;

        const { id, ...fieldsToUpdate } = updatePayload;
        if (Object.keys(fieldsToUpdate).length === 0) continue;

        threadIdsToUpdate.add(existingMessage.threadId!);
        if (updatePayload.threadId && updatePayload.threadId !== existingMessage.threadId) {
          threadIdsToUpdate.add(updatePayload.threadId);
        }

        const setClauses: string[] = [];
        const values: any = {};
        let paramIdx = 1;
        let newContent: any = null;

        const updatableFields = { ...fieldsToUpdate };

        // Special handling for content: merge in code, then update the whole field
        if (updatableFields.content) {
          const existingContent = existingMessage.content || {};
          const existingMetadata = existingContent.metadata || {};
          const updateMetadata = updatableFields.content.metadata || {};

          newContent = {
            ...existingContent,
            ...updatableFields.content,
            // Deep merge metadata
            metadata: {
              ...existingMetadata,
              ...updateMetadata,
            },
          };

          // Ensure we're updating the content field
          setClauses.push(`content = {var_content_${paramIdx}:String}`);
          values[`var_content_${paramIdx}`] = JSON.stringify(newContent);
          writtenContent.set(id, values[`var_content_${paramIdx}`]);
          paramIdx++;
          delete updatableFields.content;
        }

        // Handle other fields
        for (const key in updatableFields) {
          if (Object.prototype.hasOwnProperty.call(updatableFields, key)) {
            const dbColumn = key === 'threadId' ? 'thread_id' : key;
            setClauses.push(`"${dbColumn}" = {var_${key}_${paramIdx}:String}`);
            values[`var_${key}_${paramIdx}`] = updatableFields[key as keyof typeof updatableFields];
            paramIdx++;
          }
        }

        if (setClauses.length > 0) {
          values[`var_id_${paramIdx}`] = id;

          // Use ALTER TABLE UPDATE for ClickHouse
          const updateQuery = `
                ALTER TABLE ${TABLE_MESSAGES}
                UPDATE ${setClauses.join(', ')}
                WHERE id = {var_id_${paramIdx}:String}
              `;

          this.logger?.debug?.('Updating message', { id });

          updatePromises.push(
            this.client.command({
              query: updateQuery,
              query_params: values,
              clickhouse_settings: {
                date_time_input_format: 'best_effort',
                use_client_time_zone: 1,
                output_format_json_quote_64bit_integers: 0,
                // Wait for the mutation on the replica that ran it, so the verify
                // read below sees it, instead of rewriting the table with OPTIMIZE
                // FINAL. Not '2': with any replica down it throws UNFINISHED even
                // though the update was applied.
                mutations_sync: '1',
              },
            }),
          );
        }
      }

      // Execute all updates
      if (updatePromises.length > 0) {
        await Promise.all(updatePromises);
      }

      // Verify updates were applied and retry if needed. One read for the whole batch.
      const verifyResult = await this.client.query({
        query: `SELECT id, content, role, type, "createdAt", thread_id AS "threadId", "resourceId" FROM ${TABLE_MESSAGES} WHERE id IN {messageIds:Array(String)}`,
        query_params: { messageIds },
        clickhouse_settings: {
          date_time_input_format: 'best_effort',
          date_time_output_format: 'iso',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });
      const verifiedById = new Map<string, MastraDBMessage>();
      for (const row of transformRows<MastraDBMessage>((await verifyResult.json()).data)) {
        if (!verifiedById.has(row.id)) verifiedById.set(row.id, row);
      }

      for (const existingMessage of parsedExistingMessages) {
        const updatePayload = updatesById.get(existingMessage.id);
        if (!updatePayload) continue;

        const { id, ...fieldsToUpdate } = updatePayload;
        if (Object.keys(fieldsToUpdate).length === 0) continue;

        if (verifiedById.has(id)) {
          const updatedMessage = verifiedById.get(id);

          if (updatedMessage) {
            // Check if the update was applied correctly
            let needsRetry = false;
            for (const [key, value] of Object.entries(fieldsToUpdate)) {
              if (key === 'content') {
                // For content updates, check the stored content against the merged content written above
                const expectedContent = writtenContent.get(id);
                const actualContent =
                  typeof updatedMessage.content === 'string'
                    ? updatedMessage.content
                    : JSON.stringify(updatedMessage.content);
                if (actualContent !== expectedContent) {
                  needsRetry = true;
                  break;
                }
              } else if (updatedMessage[key as keyof MastraDBMessage] !== value) {
                needsRetry = true;
                break;
              }
            }

            if (needsRetry) {
              this.logger?.warn?.('Update not applied correctly, retrying with DELETE + INSERT', { id });
              // Use DELETE + INSERT as fallback
              await this.client.command({
                query: `DELETE FROM ${TABLE_MESSAGES} WHERE id = {messageId:String}`,
                query_params: { messageId: id },
                clickhouse_settings: {
                  date_time_input_format: 'best_effort',
                  use_client_time_zone: 1,
                  output_format_json_quote_64bit_integers: 0,
                },
              });

              // Reconstruct the updated content if needed
              let updatedContent = existingMessage.content || {};
              if (fieldsToUpdate.content) {
                const existingContent = existingMessage.content || {};
                const existingMetadata = existingContent.metadata || {};
                const updateMetadata = fieldsToUpdate.content.metadata || {};

                updatedContent = {
                  ...existingContent,
                  ...fieldsToUpdate.content,
                  metadata: {
                    ...existingMetadata,
                    ...updateMetadata,
                  },
                };
              }

              const updatedMessageData = {
                ...existingMessage,
                ...fieldsToUpdate,
                content: updatedContent,
              };

              await this.client.insert({
                table: TABLE_MESSAGES,
                format: 'JSONEachRow',
                values: [
                  {
                    id: updatedMessageData.id,
                    thread_id: updatedMessageData.threadId,
                    resourceId: updatedMessageData.resourceId,
                    content:
                      typeof updatedMessageData.content === 'string'
                        ? updatedMessageData.content
                        : JSON.stringify(updatedMessageData.content),
                    createdAt: updatedMessageData.createdAt.toISOString(),
                    role: updatedMessageData.role,
                    type: updatedMessageData.type || 'v2',
                  },
                ],
                clickhouse_settings: {
                  date_time_input_format: 'best_effort',
                  use_client_time_zone: 1,
                  output_format_json_quote_64bit_integers: 0,
                },
              });
            }
          }
        }
      }

      // Update thread timestamps with a small delay to ensure timestamp difference
      if (threadIdsToUpdate.size > 0) {
        // Add a small delay to ensure timestamp difference
        await new Promise(resolve => setTimeout(resolve, 10));

        const now = Date.now();

        // Insert a newer version of each thread; threads is a ReplacingMergeTree
        // and every read takes the newest row by updatedAt.
        const existingThreads = await this.getLatestThreads(Array.from(threadIdsToUpdate));
        if (existingThreads.size > 0) {
          await this.client.insert({
            table: TABLE_THREADS,
            format: 'JSONEachRow',
            values: Array.from(existingThreads.values()).map(existingThread => ({
              id: existingThread.id,
              resourceId: existingThread.resourceId,
              title: existingThread.title,
              metadata: serializeMetadata(existingThread.metadata),
              createdAt: existingThread.createdAt,
              // Strictly newer than the version read, so the bump always wins.
              updatedAt: new Date(Math.max(now, new Date(existingThread.updatedAt).getTime() + 1))
                .toISOString()
                .replace('Z', ''),
            })),
            clickhouse_settings: {
              date_time_input_format: 'best_effort',
              use_client_time_zone: 1,
              output_format_json_quote_64bit_integers: 0,
            },
          });
        }
      }

      // Re-fetch to return the fully updated messages, in request order.
      const updatedResult = await this.client.query({
        query: `SELECT id, content, role, type, "createdAt", thread_id AS "threadId", "resourceId" FROM ${TABLE_MESSAGES} WHERE id IN {messageIds:Array(String)}`,
        query_params: { messageIds },
        clickhouse_settings: {
          date_time_input_format: 'best_effort',
          date_time_output_format: 'iso',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });
      const updatedById = new Map<string, MastraDBMessage>();
      for (const row of transformRows<MastraDBMessage>((await updatedResult.json()).data)) {
        if (!updatedById.has(row.id)) updatedById.set(row.id, row);
      }
      const updatedMessages = messageIds.flatMap(messageId => {
        const message = updatedById.get(messageId);
        return message ? [message] : [];
      });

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
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'UPDATE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { messageIds: messages.map(m => m.id).join(',') },
        },
        error,
      );
    }
  }

  async getResourceById({ resourceId }: { resourceId: string }): Promise<StorageResourceType | null> {
    try {
      const result = await this.client.query({
        query: `SELECT id, workingMemory, metadata, createdAt, updatedAt FROM ${TABLE_RESOURCES} WHERE id = {resourceId:String} ORDER BY updatedAt DESC LIMIT 1`,
        query_params: { resourceId },
        clickhouse_settings: {
          date_time_input_format: 'best_effort',
          date_time_output_format: 'iso',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });

      const rows = await result.json();
      if (rows.data.length === 0) {
        return null;
      }

      const resource = rows.data[0] as any;
      return {
        id: resource.id,
        workingMemory:
          resource.workingMemory && typeof resource.workingMemory === 'object'
            ? JSON.stringify(resource.workingMemory)
            : resource.workingMemory,
        metadata: parseMetadata(resource.metadata),
        createdAt: new Date(resource.createdAt),
        updatedAt: new Date(resource.updatedAt),
      };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'GET_RESOURCE_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { resourceId },
        },
        error,
      );
    }
  }

  async saveResource({ resource }: { resource: StorageResourceType }): Promise<StorageResourceType> {
    try {
      await this.client.insert({
        table: TABLE_RESOURCES,
        format: 'JSONEachRow',
        values: [
          {
            id: resource.id,
            workingMemory: resource.workingMemory,
            metadata: serializeMetadata(resource.metadata),
            createdAt: resource.createdAt.toISOString(),
            updatedAt: resource.updatedAt.toISOString(),
          },
        ],
        clickhouse_settings: {
          date_time_input_format: 'best_effort',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });

      // Return resource with normalized metadata
      return {
        ...resource,
        metadata: resource.metadata || {},
      };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'SAVE_RESOURCE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { resourceId: resource.id },
        },
        error,
      );
    }
  }

  async updateResource({
    resourceId,
    workingMemory,
    metadata,
  }: {
    resourceId: string;
    workingMemory?: string;
    metadata?: Record<string, unknown>;
  }): Promise<StorageResourceType> {
    try {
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
        return this.saveResource({ resource: newResource });
      }

      const updatedResource = {
        ...existingResource,
        workingMemory: workingMemory !== undefined ? workingMemory : existingResource.workingMemory,
        metadata: {
          ...existingResource.metadata,
          ...metadata,
        },
        // Strictly newer than the current version so reads (newest by updatedAt) pick it.
        updatedAt: new Date(Math.max(Date.now(), existingResource.updatedAt.getTime() + 1)),
      };

      // Insert a new version rather than mutating: resources is a
      // ReplacingMergeTree, so this avoids an ALTER mutation plus an
      // OPTIMIZE TABLE FINAL that rewrote the whole table on every update.
      await this.saveResource({ resource: updatedResource });

      return updatedResource;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'UPDATE_RESOURCE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { resourceId },
        },
        error,
      );
    }
  }
}
