import { assertActiveObservationsApplied } from '@internal/core/memory';
import type { UpdateActiveObservationsResult, UpdateBufferedObservationsResult } from '@internal/core/memory';
import { MessageList } from '@mastra/core/agent';
import type { MastraMessageContentV2 } from '@mastra/core/agent';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { MastraDBMessage, StorageThreadType } from '@mastra/core/memory';
import {
  filterByDateRange,
  MemoryStorage,
  TABLE_MESSAGES,
  TABLE_RESOURCES,
  TABLE_THREADS,
  calculatePagination,
  createStorageErrorId,
  normalizePerPage,
  resolveRunFence,
  safelyParseJSON,
  storageMessageMatchesMetadataFilter,
  TABLE_MEMORY_RUN_FENCES,
  validateStorageMetadataFilter,
  executeRetentionPrune,
  resolveRetentionTargets,
  retentionCutoffMs,
} from '@mastra/core/storage';
import type {
  BufferedObservationChunk,
  CreateObservationalMemoryInput,
  CreateReflectionGenerationInput,
  ObservationalMemoryHistoryOptions,
  ObservationalMemoryRecord,
  RunFence,
  StorageListMessagesByResourceIdInput,
  StorageListMessagesInput,
  StorageListMessagesOutput,
  StorageListThreadsInput,
  StorageListThreadsOutput,
  StorageResourceType,
  SwapBufferedReflectionToActiveInput,
  SwapBufferedToActiveInput,
  SwapBufferedToActiveResult,
  UpdateActiveObservationsInput,
  UpdateBufferedObservationsInput,
  UpdateBufferedReflectionInput,
  UpdateObservationalMemoryConfigInput,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
} from '@mastra/core/storage';

import type { ConvexAdminClient } from '../../client';
import { ConvexDB, resolveConvexConfig } from '../../db';
import type { ConvexDomainConfig } from '../../db';
import { assertRunFence, raiseRunFence, retireRunFence, pruneRunClaims } from '../../run-fencing';
import type { RunFenceCheck } from '../../run-fencing';
import { TABLE_OBSERVATIONAL_MEMORY } from '../../types';
import type { SerializedOMChunk, SerializedOMCurrentRecord } from '../../types';

/** The server caps one read at this many documents. */
const MESSAGE_WINDOW_MAX_ROWS = 10000;

type StoredMessage = {
  id: string;
  thread_id: string;
  content: string;
  role: string;
  type: string;
  createdAt: string;
  resourceId: string | null;
  /** Set by Convex on every document. */
  _creationTime?: number;
};

type StoredMetadata = Record<string, unknown> | string | null | undefined;
type StoredThread = Omit<StorageThreadType, 'createdAt' | 'updatedAt' | 'metadata'> & {
  createdAt: string;
  updatedAt: string;
  metadata?: StoredMetadata;
};
type StoredResource = Omit<StorageResourceType, 'createdAt' | 'updatedAt' | 'metadata'> & {
  createdAt: string;
  updatedAt: string;
  metadata?: StoredMetadata;
};

function parseStoredThread(row: StoredThread): StorageThreadType {
  return {
    ...row,
    metadata: typeof row.metadata === 'string' ? safelyParseJSON(row.metadata) : row.metadata,
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
  };
}

function parseStoredResource(record: StoredResource): StorageResourceType {
  const metadata = typeof record.metadata === 'string' ? safelyParseJSON(record.metadata) : record.metadata;
  return {
    ...record,
    metadata: metadata ?? {},
    createdAt: new Date(record.createdAt),
    updatedAt: new Date(record.updatedAt),
  };
}

/**
 * Stored (Convex document) shape of an observational memory record.
 * Timestamps are ISO strings; config/metadata/bufferedObservationChunks are
 * JSON strings. Mirrors mastraObservationalMemoryTable in schema.ts.
 */
type StoredOMRecord = {
  id: string;
  lookupKey: string;
  scope: string;
  resourceId: string;
  threadId?: string | null;
  activeObservations: string;
  activeObservationsPendingUpdate?: string | null;
  originType: string;
  config: string;
  generationCount: number;
  lastObservedAt?: string | null;
  lastReflectionAt?: string | null;
  pendingMessageTokens: number;
  totalTokensObserved: number;
  observationTokenCount: number;
  isObserving: boolean;
  isReflecting: boolean;
  observedMessageIds?: string[] | null;
  observedTimezone?: string | null;
  bufferedObservations?: string | null;
  bufferedObservationTokens?: number | null;
  bufferedMessageIds?: string[] | null;
  bufferedReflection?: string | null;
  bufferedReflectionTokens?: number | null;
  bufferedReflectionInputTokens?: number | null;
  reflectedObservationLineCount?: number | null;
  bufferedObservationChunks?: string | null;
  isBufferingObservation: boolean;
  isBufferingReflection: boolean;
  lastBufferedAtTokens: number;
  lastBufferedAtTime?: string | null;
  metadata?: string | null;
  supersededBy?: string | null;
  createdAt: string;
  updatedAt: string;
  /** Only on the record `omSwapBufferedReflection` returns; never stored. */
  bufferedReflectionVerified?: boolean;
};

function toISO(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function serializeOMChunk(chunk: BufferedObservationChunk): SerializedOMChunk {
  return {
    ...chunk,
    lastObservedAt: toISO(chunk.lastObservedAt),
    createdAt: toISO(chunk.createdAt),
  };
}

function parseOMChunk(chunk: SerializedOMChunk): BufferedObservationChunk {
  return {
    ...chunk,
    lastObservedAt: new Date(chunk.lastObservedAt),
    createdAt: new Date(chunk.createdAt),
  };
}

function parseStoredOMChunks(value: string | null | undefined): BufferedObservationChunk[] | undefined {
  if (!value) return undefined;
  const parsed = safelyParseJSON(value);
  if (!Array.isArray(parsed)) return undefined;
  return parsed.map(chunk => parseOMChunk(chunk));
}

function parseStoredOMRecord(doc: StoredOMRecord): ObservationalMemoryRecord {
  const config = safelyParseJSON(doc.config);
  const metadata = doc.metadata ? safelyParseJSON(doc.metadata) : undefined;
  return {
    id: doc.id,
    scope: doc.scope as ObservationalMemoryRecord['scope'],
    threadId: doc.threadId || null,
    resourceId: doc.resourceId,
    createdAt: new Date(doc.createdAt),
    updatedAt: new Date(doc.updatedAt),
    lastObservedAt: doc.lastObservedAt ? new Date(doc.lastObservedAt) : undefined,
    originType: (doc.originType || 'initial') as ObservationalMemoryRecord['originType'],
    generationCount: Number(doc.generationCount || 0),
    activeObservations: doc.activeObservations || '',
    bufferedObservationChunks: parseStoredOMChunks(doc.bufferedObservationChunks),
    // Deprecated fields (for backward compatibility)
    bufferedObservations: doc.activeObservationsPendingUpdate || undefined,
    bufferedObservationTokens: doc.bufferedObservationTokens ? Number(doc.bufferedObservationTokens) : undefined,
    bufferedMessageIds: undefined, // Use bufferedObservationChunks instead
    bufferedReflection: doc.bufferedReflection || undefined,
    bufferedReflectionTokens: doc.bufferedReflectionTokens ? Number(doc.bufferedReflectionTokens) : undefined,
    bufferedReflectionInputTokens: doc.bufferedReflectionInputTokens
      ? Number(doc.bufferedReflectionInputTokens)
      : undefined,
    reflectedObservationLineCount: doc.reflectedObservationLineCount
      ? Number(doc.reflectedObservationLineCount)
      : undefined,
    totalTokensObserved: Number(doc.totalTokensObserved || 0),
    observationTokenCount: Number(doc.observationTokenCount || 0),
    pendingMessageTokens: Number(doc.pendingMessageTokens || 0),
    isReflecting: Boolean(doc.isReflecting),
    isObserving: Boolean(doc.isObserving),
    isBufferingObservation: Boolean(doc.isBufferingObservation),
    isBufferingReflection: Boolean(doc.isBufferingReflection),
    lastBufferedAtTokens: Number(doc.lastBufferedAtTokens || 0),
    lastBufferedAtTime: doc.lastBufferedAtTime ? new Date(doc.lastBufferedAtTime) : null,
    config: (config as Record<string, unknown>) ?? {},
    metadata: (metadata as Record<string, unknown>) ?? undefined,
    observedMessageIds: doc.observedMessageIds || undefined,
    observedTimezone: doc.observedTimezone || undefined,
    supersededBy: doc.supersededBy ?? null,
  };
}

export class MemoryConvex extends MemoryStorage {
  /**
   * Tables `prune()` can clean up. Run fences anchor on `retiredAt` (epoch ms), which stays unset until the
   * execution holding the fence settles, so a running execution's fence is
   * never pruned.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    runFences: { table: TABLE_MEMORY_RUN_FENCES, column: 'retiredAt', indexed: false, anchorType: 'epoch-ms' },
  };

  override readonly supportsPartialThreadUpdate = true;
  readonly supportsObservationalMemory = true;
  readonly supportsObservationalMemoryHistorySearch = true;

  #db: ConvexDB;
  #client: ConvexAdminClient;
  constructor(config: ConvexDomainConfig) {
    super();
    this.#client = resolveConvexConfig(config);
    this.#db = new ConvexDB(this.#client);
  }

  override supportsRunFencing(): boolean {
    return true;
  }

  override async raiseRunFence(fence: RunFence): Promise<boolean> {
    return raiseRunFence(this.#client, fence);
  }

  override async retireRunFence(fence: RunFence): Promise<boolean> {
    return retireRunFence(this.#client, fence);
  }

  #runFenceCheck(fence: RunFence | undefined, operation: string): RunFenceCheck | undefined {
    const resolved = resolveRunFence(this, fence);
    return resolved && { claims: TABLE_MEMORY_RUN_FENCES, fence: resolved, operation };
  }

  /** The store to write through: fenced when the write carries or inherits a fence. */
  #dbFor(fence: RunFence | undefined, operation: string): ConvexDB {
    return this.#db.fenced(this.#runFenceCheck(fence, operation));
  }

  /** False once the deployed Convex functions are known to predate the listMessagesWindow op. */
  #messageWindowSupported = true;

  /**
   * Reads the first `limit` rows in `createdAt` order: of one thread through the
   * by_thread_created index, or of a whole resource through by_resource_created when no
   * thread is given. Returns undefined when the deployed Convex functions are older than
   * this package, so the caller falls back to the full read.
   */
  async #readMessageWindow(
    scope: { threadId: string; resourceId?: string } | { threadId?: undefined; resourceId: string },
    direction: 'ASC' | 'DESC',
    limit: number,
  ): Promise<StoredMessage[] | undefined> {
    if (!this.#messageWindowSupported) return undefined;
    try {
      return await this.#db.listMessagesWindow<StoredMessage>({
        ...(scope.threadId !== undefined ? { threadId: scope.threadId } : {}),
        // A resource-only read pages that resource, even an empty id; on a thread read an empty
        // resource id means no resource filter, as in the full read.
        ...(scope.threadId === undefined || scope.resourceId ? { resourceId: scope.resourceId } : {}),
        direction: direction === 'ASC' ? 'asc' : 'desc',
        limit,
      });
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Unsupported operation listMessagesWindow')) {
        this.#messageWindowSupported = false;
        return undefined;
      }
      throw error;
    }
  }

  async init(): Promise<void> {
    // No-op for Convex; schema is managed server-side.
  }

  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const targets = resolveRetentionTargets({
      policies,
      descriptor: MemoryConvex.retentionTables,
      order: ['runFences'],
    });
    return executeRetentionPrune({
      domain: 'memory',
      targets,
      options,
      cutoffFor: (target, now) => retentionCutoffMs(target.policy, now),
      deleteBatch: (_target, cutoff, limit) =>
        pruneRunClaims(this.#client, TABLE_MEMORY_RUN_FENCES, 'retiredAt', Number(cutoff), limit),
    });
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.clearTable({ tableName: TABLE_THREADS });
    await this.#db.clearTable({ tableName: TABLE_MESSAGES });
    await this.#db.clearTable({ tableName: TABLE_RESOURCES });
    await this.#db.clearTable({ tableName: TABLE_OBSERVATIONAL_MEMORY });
    await this.#db.clearTable({ tableName: TABLE_MEMORY_RUN_FENCES });
  }

  async getThreadById({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId?: string;
  }): Promise<StorageThreadType | null> {
    const row = await this.#db.load<StoredThread | null>({
      tableName: TABLE_THREADS,
      keys: { id: threadId },
    });

    if (!row || (resourceId !== undefined && row.resourceId !== resourceId)) return null;

    return parseStoredThread(row);
  }

  async saveThread({ thread, fence }: { thread: StorageThreadType; fence?: RunFence }): Promise<StorageThreadType> {
    await this.#dbFor(fence, 'saveThread').insert({
      tableName: TABLE_THREADS,
      record: {
        ...thread,
        metadata: thread.metadata ?? {},
      },
    });
    return thread;
  }

  #metadataComparisonUnsupported = false;

  override async updateThreadMetadata(
    args: Parameters<MemoryStorage['updateThreadMetadata']>[0],
  ): Promise<StorageThreadType | null> {
    if (this.#metadataComparisonUnsupported) return super.updateThreadMetadata(args);
    const { id, resourceId, update, fence } = args;
    let callbackFailed = false;
    try {
      const db = this.#dbFor(fence, 'updateThreadMetadata');
      const attempts = 100;
      for (let attempt = 0; attempt < attempts; attempt++) {
        const thread = await this.getThreadById({ threadId: id, resourceId });
        if (!thread) return null;
        // The callback can mutate the object it receives.
        const expected = structuredClone(thread.metadata ?? {});
        let metadata: Record<string, unknown> | undefined;
        try {
          metadata = update(thread);
        } catch (error) {
          callbackFailed = true;
          throw error;
        }
        if (!metadata) return thread;
        try {
          const result = await db.compareAndSetThreadMetadata({ id, resourceId, expected, metadata });
          if (result.status === 'written') return parseStoredThread(result.thread);
          if (result.status === 'missing') return null;
          if (result.status !== 'changed') throw new Error('Unexpected Convex metadata update response');
        } catch (error) {
          if (!(error instanceof Error && error.message === 'Unsupported operation compareAndSetThreadMetadata'))
            throw error;
          if (!this.#metadataComparisonUnsupported) {
            this.#metadataComparisonUnsupported = true;
            this.logger.warn(
              'The deployed Convex functions cannot update thread metadata atomically across processes. Concurrent changes can be lost. Redeploy your Convex functions, then restart this process.',
            );
          }
          return super.updateThreadMetadata(args);
        }
        if (attempt + 1 < attempts)
          await new Promise(resolve => setTimeout(resolve, Math.random() * Math.min(2 ** attempt, 50)));
      }
      throw new Error(`Thread ${id} metadata kept changing after ${attempts} attempts`);
    } catch (error) {
      if (callbackFailed || error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('CONVEX', 'UPDATE_THREAD_METADATA', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: id },
          text: error instanceof Error ? error.message : `Failed to update metadata of thread ${id}`,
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
    const updated = await this.#dbFor(fence, 'updateThread').updateThread({
      id,
      title,
      metadata,
      updatedAt: new Date(),
    });

    if (!updated) {
      throw new MastraError({
        id: createStorageErrorId('CONVEX', 'UPDATE_THREAD', 'THREAD_NOT_FOUND'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: `Thread ${id} not found`,
      });
    }

    return parseStoredThread(updated);
  }

  async deleteThread({ threadId }: { threadId: string }): Promise<void> {
    const messages = await this.#db.queryTable<StoredMessage>(TABLE_MESSAGES, [
      { field: 'thread_id', value: threadId },
    ]);
    await this.#db.deleteMany(
      TABLE_MESSAGES,
      messages.map(msg => msg.id),
    );
    await this.#db.deleteMany(TABLE_THREADS, [threadId]);
  }

  async listThreads(args: StorageListThreadsInput): Promise<StorageListThreadsOutput> {
    const { page = 0, perPage: perPageInput, orderBy, filter } = args;

    try {
      // Validate pagination input before normalization
      // This ensures page === 0 when perPageInput === false
      this.validatePaginationInput(page, perPageInput ?? 100);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CONVEX', 'LIST_THREADS', 'INVALID_PAGE'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { page, ...(perPageInput !== undefined && { perPage: perPageInput }) },
        },
        error instanceof Error ? error : new Error('Invalid pagination parameters'),
      );
    }

    const perPage = normalizePerPage(perPageInput, 100);

    try {
      this.validateMetadataKeys(filter?.metadata);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CONVEX', 'LIST_THREADS', 'INVALID_METADATA_KEY'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { metadataKeys: filter?.metadata ? Object.keys(filter.metadata).join(', ') : '' },
        },
        error instanceof Error ? error : new Error('Invalid metadata key'),
      );
    }

    const { field, direction } = this.parseOrderBy(orderBy);
    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);

    // Build query filters
    const queryFilters: Array<{ field: string; value: any }> = [];

    if (filter?.resourceId) {
      queryFilters.push({ field: 'resourceId', value: filter.resourceId });
    }

    const rows = await this.#db.queryTable<StoredThread>(TABLE_THREADS, queryFilters);

    let threads = rows.map(row => parseStoredThread(row));

    // Apply metadata filters if provided (AND logic)
    if (filter?.metadata && Object.keys(filter.metadata).length > 0) {
      threads = threads.filter(thread => {
        if (!thread.metadata || typeof thread.metadata !== 'object' || Array.isArray(thread.metadata)) return false;
        return Object.entries(filter.metadata!).every(([key, value]) => thread.metadata![key] === value);
      });
    }

    threads.sort((a, b) => {
      const aValue = a[field];
      const bValue = b[field];
      const aTime = aValue instanceof Date ? aValue.getTime() : new Date(aValue as any).getTime();
      const bTime = bValue instanceof Date ? bValue.getTime() : new Date(bValue as any).getTime();
      return direction === 'ASC' ? aTime - bTime : bTime - aTime;
    });

    const total = threads.length;
    const paginated = perPageInput === false ? threads : threads.slice(offset, offset + perPage);

    return {
      threads: paginated,
      total,
      page,
      perPage: perPageForResponse,
      hasMore: perPageInput === false ? false : offset + perPage < total,
    };
  }

  async listMessages(args: StorageListMessagesInput): Promise<StorageListMessagesOutput> {
    const { threadId, resourceId, include, filter, perPage: perPageInput, page = 0, orderBy } = args;
    const metadataFilter = validateStorageMetadataFilter(filter?.metadata);

    // Normalize threadId to array
    const threadIds = Array.isArray(threadId) ? threadId : [threadId];

    if (threadIds.length === 0 || threadIds.some(id => !id.trim())) {
      throw new MastraError(
        {
          id: createStorageErrorId('CONVEX', 'LIST_MESSAGES', 'INVALID_THREAD_ID'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { threadId: Array.isArray(threadId) ? threadId.join(',') : threadId },
        },
        new Error('threadId must be a non-empty string or array of non-empty strings'),
      );
    }

    const perPage = normalizePerPage(perPageInput, 40);
    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);
    const { field, direction } = this.parseOrderBy(orderBy, 'ASC');

    // When perPage is 0 with no includes, there's nothing to return.
    if (perPage === 0 && (!include || include.length === 0)) {
      return { messages: [], total: 0, page, perPage: perPageForResponse, hasMore: false };
    }

    // When perPage is 0, we only need included messages — skip full thread load
    if (perPage === 0 && include && include.length > 0) {
      const messages = await this._getIncludedMessages(include, undefined, resourceId);
      const list = new MessageList().add(messages, 'memory');
      return {
        messages: this._sortMessages(list.get.all.db(), field, direction),
        total: 0,
        page,
        perPage: perPageForResponse,
        hasMore: false,
      };
    }

    // Fetch messages from all threads
    if (
      args.includeTotal === false &&
      perPageInput !== false &&
      threadIds.length === 1 &&
      field === 'createdAt' &&
      !include?.length &&
      !filter?.dateRange &&
      !metadataFilter &&
      offset + perPage + 1 <= MESSAGE_WINDOW_MAX_ROWS
    ) {
      const windowRows = await this.#readMessageWindow(
        { threadId: threadIds[0]!, resourceId },
        direction,
        offset + perPage + 1,
      );
      if (windowRows) {
        const pageRows = windowRows.slice(offset, offset + perPage);
        const hasMore = windowRows.length > offset + perPage;
        return {
          messages: this._sortMessages(
            pageRows.map(row => this.parseStoredMessage(row)),
            field,
            direction,
          ),
          total: offset + pageRows.length + (hasMore ? 1 : 0),
          page,
          perPage: perPageForResponse,
          hasMore,
        };
      }
    }

    let rows: StoredMessage[] = [];
    for (const tid of threadIds) {
      const threadRows = await this.#db.queryTable<StoredMessage>(TABLE_MESSAGES, [{ field: 'thread_id', value: tid }]);
      rows.push(...threadRows);
    }

    if (resourceId) {
      rows = rows.filter(row => row.resourceId === resourceId);
    }

    // Apply date range filter
    rows = filterByDateRange(rows, row => new Date(row.createdAt), filter?.dateRange);
    rows = rows.filter(row => storageMessageMatchesMetadataFilter(row.content, metadataFilter));

    rows.sort((a, b) => {
      const aValue =
        field === 'createdAt' || field === 'updatedAt'
          ? new Date((a as Record<string, any>)[field]).getTime()
          : (a as Record<string, any>)[field];
      const bValue =
        field === 'createdAt' || field === 'updatedAt'
          ? new Date((b as Record<string, any>)[field]).getTime()
          : (b as Record<string, any>)[field];
      if (typeof aValue === 'number' && typeof bValue === 'number') {
        return direction === 'ASC' ? aValue - bValue : bValue - aValue;
      }
      return direction === 'ASC'
        ? String(aValue).localeCompare(String(bValue))
        : String(bValue).localeCompare(String(aValue));
    });

    const totalThreadMessages = rows.length;
    const paginatedRows = perPageInput === false ? rows : rows.slice(offset, offset + perPage);
    let messages = paginatedRows.map(row => this.parseStoredMessage(row));
    const messageIds = new Set(messages.map(msg => msg.id));

    if (include && include.length > 0) {
      // Pre-populate cache with already-fetched thread messages, but only when
      // rows represent a full unfiltered thread snapshot. When resourceId or
      // dateRange filters are active, the rows are a subset and would cause
      // addContextMessages() to compute neighbors from a truncated snapshot.
      const preloadedThreads = new Map<string, StoredMessage[]>();
      if (!resourceId && !filter?.dateRange && !metadataFilter) {
        for (const tid of threadIds) {
          preloadedThreads.set(
            tid,
            rows.filter(r => r.thread_id === tid),
          );
        }
      }

      const includedMessages = await this._getIncludedMessages(include, preloadedThreads, resourceId);
      for (const msg of includedMessages) {
        if (!messageIds.has(msg.id)) {
          messages.push(msg);
          messageIds.add(msg.id);
        }
      }
    }

    messages = this._sortMessages(messages, field, direction);

    const hasMore = metadataFilter
      ? perPageInput !== false && offset + perPage < totalThreadMessages
      : include && include.length > 0
        ? new Set(messages.filter(m => m.threadId === threadId).map(m => m.id)).size < totalThreadMessages
        : perPageInput === false
          ? false
          : offset + perPage < totalThreadMessages;

    return {
      messages,
      total: totalThreadMessages,
      page,
      perPage: perPageForResponse,
      hasMore,
    };
  }

  async listMessagesByResourceId(args: StorageListMessagesByResourceIdInput): Promise<StorageListMessagesOutput> {
    const { resourceId, filter, perPage: perPageInput, page = 0, orderBy } = args;
    const metadataFilter = validateStorageMetadataFilter(filter?.metadata);
    const { field, direction } = this.parseOrderBy(orderBy, 'ASC');

    // Normalize perPage for query (false → MAX_SAFE_INTEGER, 0 → 0, undefined → 40)
    const perPage = normalizePerPage(perPageInput, 40);

    if (page < 0) {
      throw new MastraError(
        {
          id: createStorageErrorId('CONVEX', 'LIST_MESSAGES_BY_RESOURCE_ID', 'INVALID_PAGE'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { page },
        },
        new Error('page must be >= 0'),
      );
    }

    // Prevent unreasonably large page values that could cause performance issues
    const maxOffset = Number.MAX_SAFE_INTEGER / 2;
    if (page * perPage > maxOffset) {
      throw new MastraError(
        {
          id: createStorageErrorId('CONVEX', 'LIST_MESSAGES_BY_RESOURCE_ID', 'INVALID_PAGE'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { page, perPage },
        },
        new Error('page value too large'),
      );
    }

    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);

    if (
      args.includeTotal === false &&
      perPageInput !== false &&
      field === 'createdAt' &&
      !filter?.dateRange &&
      !metadataFilter &&
      offset + perPage + 1 <= MESSAGE_WINDOW_MAX_ROWS
    ) {
      const windowRows = await this.#readMessageWindow({ resourceId }, direction, offset + perPage + 1);
      if (windowRows) {
        const pageRows = windowRows.slice(offset, offset + perPage);
        const hasMore = windowRows.length > offset + perPage;
        const list = new MessageList().add(
          pageRows.map(row => this.parseStoredMessage(row)),
          'memory',
        );
        return {
          messages: list.get.all.db(),
          total: offset + pageRows.length + (hasMore ? 1 : 0),
          page,
          perPage: perPageForResponse,
          hasMore,
        };
      }
    }

    // Get all messages for the resource across all threads (hits the by_resource index)
    let rows = await this.#db.queryTable<StoredMessage>(TABLE_MESSAGES, [{ field: 'resourceId', value: resourceId }]);

    // Apply date range filter
    rows = filterByDateRange(rows, row => new Date(row.createdAt), filter?.dateRange);
    rows = rows.filter(row => storageMessageMatchesMetadataFilter(row.content, metadataFilter));

    rows = this._sortStoredMessages(rows, field, direction);

    const total = rows.length;
    const paginatedRows = rows.slice(offset, offset + perPage);

    const list = new MessageList().add(
      paginatedRows.map(row => this.parseStoredMessage(row)),
      'memory',
    );

    return {
      messages: list.get.all.db(),
      total,
      page,
      perPage: perPageForResponse,
      hasMore: offset + paginatedRows.length < total,
    };
  }

  async listMessagesById({ messageIds }: { messageIds: string[] }): Promise<{ messages: MastraDBMessage[] }> {
    if (messageIds.length === 0) {
      return { messages: [] };
    }
    const rows = await this.#db.loadMany<StoredMessage>(TABLE_MESSAGES, messageIds);
    const filtered = rows.map(row => this.parseStoredMessage(row));
    const list = new MessageList().add(filtered, 'memory');
    return { messages: list.get.all.db() };
  }

  async saveMessages({
    messages,
    fence,
  }: {
    messages: MastraDBMessage[];
    fence?: RunFence;
  }): Promise<{ messages: MastraDBMessage[] }> {
    if (messages.length === 0) return { messages: [] };
    const db = this.#dbFor(fence, 'saveMessages');

    const normalized = messages.map(message => {
      if (!message.threadId) {
        throw new Error('Thread ID is required');
      }
      if (!message.resourceId) {
        throw new Error('Resource ID is required');
      }
      const createdAt = message.createdAt instanceof Date ? message.createdAt.toISOString() : message.createdAt;
      return {
        id: message.id,
        thread_id: message.threadId,
        content: JSON.stringify(message.content),
        role: message.role,
        type: message.type || 'v2',
        createdAt,
        resourceId: message.resourceId,
      };
    });

    await db.batchInsert({
      tableName: TABLE_MESSAGES,
      records: normalized,
    });

    // Update thread updatedAt timestamps for all affected threads
    const threadIds = [...new Set(messages.map(m => m.threadId).filter(Boolean) as string[])];
    const now = new Date();
    for (const threadId of threadIds) {
      await db.patch({
        tableName: TABLE_THREADS,
        id: threadId,
        record: { updatedAt: now.toISOString() },
      });
    }

    const list = new MessageList().add(messages, 'memory');
    return { messages: list.get.all.db() };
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
    if (messages.length === 0) return [];
    const check = this.#runFenceCheck(fence, 'updateMessages');
    const db = this.#db.fenced(check);

    const existingRows = await this.#db.loadMany<StoredMessage>(
      TABLE_MESSAGES,
      messages.map(message => message.id),
    );
    const existing = new Map(existingRows.map(row => [row.id, row]));
    const updated: MastraDBMessage[] = [];
    const affectedThreadIds = new Set<string>();

    for (const update of messages) {
      const current = existing.get(update.id);
      if (!current) continue;

      // Track old thread for timestamp update
      affectedThreadIds.add(current.thread_id);

      if (update.threadId) {
        // Track new thread for timestamp update when moving messages
        affectedThreadIds.add(update.threadId);
        current.thread_id = update.threadId;
      }
      if (update.resourceId !== undefined) {
        current.resourceId = update.resourceId ?? null;
      }
      if (update.role) {
        current.role = update.role;
      }
      if (update.type) {
        current.type = update.type;
      }
      if (update.content) {
        const existingContent = safelyParseJSON(current.content) || {};
        const mergedContent = {
          ...existingContent,
          ...update.content,
          ...(existingContent.metadata && update.content.metadata
            ? { metadata: { ...existingContent.metadata, ...update.content.metadata } }
            : {}),
        };
        current.content = JSON.stringify(mergedContent);
      }

      await db.insert({
        tableName: TABLE_MESSAGES,
        record: current,
      });
      updated.push(this.parseStoredMessage(current));
    }

    if (updated.length === 0) {
      await assertRunFence(this.#client, check);
      return updated;
    }

    // Update thread updatedAt timestamps for all affected threads
    const now = new Date();
    for (const threadId of affectedThreadIds) {
      await db.patch({
        tableName: TABLE_THREADS,
        id: threadId,
        record: { updatedAt: now.toISOString() },
      });
    }

    return updated;
  }

  async deleteMessages(messageIds: string[], options?: { fence?: RunFence }): Promise<void> {
    await this.#dbFor(options?.fence, 'deleteMessages').deleteMany(TABLE_MESSAGES, messageIds);
  }

  async saveResource({ resource }: { resource: StorageResourceType }): Promise<StorageResourceType> {
    const record: Record<string, unknown> = {
      ...resource,
      createdAt: resource.createdAt instanceof Date ? resource.createdAt.toISOString() : resource.createdAt,
      updatedAt: resource.updatedAt instanceof Date ? resource.updatedAt.toISOString() : resource.updatedAt,
    };
    // Only include metadata if it's defined
    if (resource.metadata !== undefined) {
      record.metadata = resource.metadata;
    }
    await this.#db.insert({
      tableName: TABLE_RESOURCES,
      record,
    });
    return resource;
  }

  async getResourceById({ resourceId }: { resourceId: string }): Promise<StorageResourceType | null> {
    const record = await this.#db.load<StoredResource | null>({
      tableName: TABLE_RESOURCES,
      keys: { id: resourceId },
    });
    if (!record) return null;

    return parseStoredResource(record);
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
    const now = new Date();
    const updated = await this.#dbFor(fence, 'updateResource').updateResource({
      resourceId,
      workingMemory,
      metadata,
      createdAt: now,
      updatedAt: now,
    });

    return parseStoredResource(updated);
  }

  private _sortStoredMessages(rows: StoredMessage[], field: string, direction: string): StoredMessage[] {
    return rows.sort((a, b) => {
      const aValue =
        field === 'createdAt' || field === 'updatedAt'
          ? new Date((a as Record<string, any>)[field]).getTime()
          : (a as Record<string, any>)[field];
      const bValue =
        field === 'createdAt' || field === 'updatedAt'
          ? new Date((b as Record<string, any>)[field]).getTime()
          : (b as Record<string, any>)[field];
      const order =
        typeof aValue === 'number' && typeof bValue === 'number'
          ? aValue - bValue
          : String(aValue).localeCompare(String(bValue));
      // Break ties by creation time, as Convex indexes do, so this read and the indexed window
      // read return equal timestamps in the same order in both directions.
      const tied = order || (a._creationTime ?? 0) - (b._creationTime ?? 0);
      return direction === 'ASC' ? tied : -tied;
    });
  }

  private _sortMessages(messages: MastraDBMessage[], field: string, direction: string): MastraDBMessage[] {
    return messages.sort((a, b) => {
      const aValue =
        field === 'createdAt' || field === 'updatedAt' ? new Date((a as any)[field]).getTime() : (a as any)[field];
      const bValue =
        field === 'createdAt' || field === 'updatedAt' ? new Date((b as any)[field]).getTime() : (b as any)[field];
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
   * @param preloadedThreads - Thread snapshots already loaded by the caller, reused instead of re-querying.
   * @param resourceId - When set, restricts both the pinned messages and their context
   * to that resource so an id from another resource returns nothing.
   */
  private async _getIncludedMessages(
    include: NonNullable<StorageListMessagesInput['include']>,
    preloadedThreads?: Map<string, StoredMessage[]>,
    resourceId?: string,
  ): Promise<MastraDBMessage[]> {
    if (include.length === 0) return [];

    const resourceFilters = resourceId ? [{ field: 'resourceId', value: resourceId }] : [];

    const messages: MastraDBMessage[] = [];
    const messageIds = new Set<string>();
    const threadMessagesCache = new Map<string, StoredMessage[]>(preloadedThreads ?? []);
    const cachedTargets = new Map<string, { threadId: string; row: StoredMessage }>();

    for (const [threadId, rows] of threadMessagesCache) {
      for (const row of rows) {
        cachedTargets.set(row.id, { threadId, row });
      }
    }

    for (const includeItem of include) {
      let targetThreadId: string | undefined;
      let target: StoredMessage | undefined;

      const cached = cachedTargets.get(includeItem.id);
      if (cached) {
        target = cached.row;
        targetThreadId = cached.threadId;
      }

      // If not found, query by message ID directly
      if (!target) {
        const messageRows = await this.#db.queryTable<StoredMessage>(TABLE_MESSAGES, [
          { field: 'id', value: includeItem.id },
          ...resourceFilters,
        ]);
        if (messageRows.length > 0) {
          target = messageRows[0];
          targetThreadId = target!.thread_id;

          if (targetThreadId && !threadMessagesCache.has(targetThreadId)) {
            const otherThreadRows = await this.#db.queryTable<StoredMessage>(TABLE_MESSAGES, [
              { field: 'thread_id', value: targetThreadId },
              ...resourceFilters,
            ]);
            threadMessagesCache.set(targetThreadId, otherThreadRows);
            for (const row of otherThreadRows) {
              cachedTargets.set(row.id, { threadId: targetThreadId, row });
            }
          }
        }
      }

      if (!target || !targetThreadId) continue;

      if (!messageIds.has(target.id)) {
        messages.push(this.parseStoredMessage(target));
        messageIds.add(target.id);
      }

      const targetThreadRows = threadMessagesCache.get(targetThreadId) || [];
      await this.addContextMessages({
        includeItem,
        allMessages: targetThreadRows,
        targetThreadId,
        messageIds,
        messages,
      });
    }

    return messages;
  }

  private parseStoredMessage(message: StoredMessage): MastraDBMessage {
    const content = safelyParseJSON(message.content);
    return {
      id: message.id,
      threadId: message.thread_id,
      content,
      role: message.role as MastraDBMessage['role'],
      type: message.type,
      createdAt: new Date(message.createdAt),
      resourceId: message.resourceId ?? undefined,
    };
  }

  private async addContextMessages({
    includeItem,
    allMessages,
    targetThreadId,
    messageIds,
    messages,
  }: {
    includeItem: NonNullable<StorageListMessagesInput['include']>[number];
    allMessages: StoredMessage[];
    targetThreadId: string;
    messageIds: Set<string>;
    messages: MastraDBMessage[];
  }): Promise<void> {
    const ordered = allMessages
      .filter(row => row.thread_id === targetThreadId)
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

    const targetIndex = ordered.findIndex(row => row.id === includeItem.id);
    if (targetIndex === -1) return;

    if (includeItem.withPreviousMessages) {
      const start = Math.max(0, targetIndex - includeItem.withPreviousMessages);
      for (let i = start; i < targetIndex; i++) {
        const row = ordered[i];
        if (row && !messageIds.has(row.id)) {
          messages.push(this.parseStoredMessage(row));
          messageIds.add(row.id);
        }
      }
    }

    if (includeItem.withNextMessages) {
      const end = Math.min(ordered.length, targetIndex + includeItem.withNextMessages + 1);
      for (let i = targetIndex + 1; i < end; i++) {
        const row = ordered[i];
        if (row && !messageIds.has(row.id)) {
          messages.push(this.parseStoredMessage(row));
          messageIds.add(row.id);
        }
      }
    }
  }

  // ============================================
  // Observational Memory Methods
  // ============================================

  private getOMKey(threadId: string | null, resourceId: string): string {
    return threadId ? `thread:${threadId}` : `resource:${resourceId}`;
  }

  private omRecordNotFound(operation: string, id: string): MastraError {
    return new MastraError({
      id: createStorageErrorId('CONVEX', operation, 'NOT_FOUND'),
      text: `Observational memory record not found: ${id}`,
      domain: ErrorDomain.STORAGE,
      category: ErrorCategory.THIRD_PARTY,
      details: { id },
    });
  }

  async getObservationalMemory(threadId: string | null, resourceId: string): Promise<ObservationalMemoryRecord | null> {
    const lookupKey = this.getOMKey(threadId, resourceId);
    const doc = await this.#db.omGetLatest<StoredOMRecord>(lookupKey);
    return doc ? parseStoredOMRecord(doc) : null;
  }

  async getObservationalMemoryHistory(
    threadId: string | null,
    resourceId: string,
    limit: number = 10,
    options?: ObservationalMemoryHistoryOptions,
  ): Promise<ObservationalMemoryRecord[]> {
    const lookupKey = this.getOMKey(threadId, resourceId);
    const docs = await this.#db.omGetHistory<StoredOMRecord>({
      lookupKey,
      limit,
      from: options?.from ? options.from.toISOString() : undefined,
      to: options?.to ? options.to.toISOString() : undefined,
      offset: options?.offset ?? undefined,
      groupId: options?.groupId,
      recordId: options?.recordId,
      beforeGeneration: options?.beforeGeneration,
      afterGeneration: options?.afterGeneration,
      sortDirection: options?.sortDirection,
    });
    return docs.map(doc => parseStoredOMRecord(doc));
  }

  async initializeObservationalMemory(input: CreateObservationalMemoryInput): Promise<ObservationalMemoryRecord> {
    const now = new Date();
    const lookupKey = this.getOMKey(input.threadId, input.resourceId);
    // Never reused: a write addressed to a cleared record must not land on its successor. The
    // server inserts the record only when the key has no live record, else returns that one.
    const id = crypto.randomUUID();

    const record: ObservationalMemoryRecord = {
      id,
      scope: input.scope,
      threadId: input.threadId,
      resourceId: input.resourceId,
      createdAt: now,
      updatedAt: now,
      // lastObservedAt starts undefined - all messages are "unobserved" initially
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

    const doc = await this.#db.omInitialize<StoredOMRecord>({
      id,
      lookupKey,
      scope: input.scope,
      resourceId: input.resourceId,
      threadId: input.threadId || null,
      activeObservations: '',
      activeObservationsPendingUpdate: null,
      originType: 'initial',
      config: JSON.stringify(input.config ?? {}),
      generationCount: 0,
      lastObservedAt: null,
      lastReflectionAt: null,
      pendingMessageTokens: 0,
      totalTokensObserved: 0,
      observationTokenCount: 0,
      isObserving: false,
      isReflecting: false,
      isBufferingObservation: false,
      isBufferingReflection: false,
      lastBufferedAtTokens: 0,
      lastBufferedAtTime: null,
      observedTimezone: input.observedTimezone || null,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });

    return doc ? parseStoredOMRecord(doc) : record;
  }

  async insertObservationalMemoryRecord(record: ObservationalMemoryRecord): Promise<void> {
    const lookupKey = this.getOMKey(record.threadId, record.resourceId);
    await this.#db.insert({
      tableName: TABLE_OBSERVATIONAL_MEMORY,
      record: {
        id: record.id,
        lookupKey,
        scope: record.scope,
        resourceId: record.resourceId,
        threadId: record.threadId || null,
        activeObservations: record.activeObservations || '',
        activeObservationsPendingUpdate: null,
        originType: record.originType || 'initial',
        config: JSON.stringify(record.config ?? {}),
        generationCount: record.generationCount || 0,
        lastObservedAt: record.lastObservedAt ? toISO(record.lastObservedAt) : null,
        lastReflectionAt: null,
        pendingMessageTokens: record.pendingMessageTokens || 0,
        totalTokensObserved: record.totalTokensObserved || 0,
        observationTokenCount: record.observationTokenCount || 0,
        observedMessageIds: record.observedMessageIds || null,
        bufferedObservationChunks: JSON.stringify(
          (Array.isArray(record.bufferedObservationChunks) ? record.bufferedObservationChunks : []).map(chunk =>
            serializeOMChunk(chunk),
          ),
        ),
        bufferedReflection: record.bufferedReflection || null,
        bufferedReflectionTokens: record.bufferedReflectionTokens ?? null,
        bufferedReflectionInputTokens: record.bufferedReflectionInputTokens ?? null,
        reflectedObservationLineCount: record.reflectedObservationLineCount ?? null,
        isObserving: record.isObserving || false,
        isReflecting: record.isReflecting || false,
        isBufferingObservation: record.isBufferingObservation || false,
        isBufferingReflection: record.isBufferingReflection || false,
        lastBufferedAtTokens: record.lastBufferedAtTokens || 0,
        lastBufferedAtTime: record.lastBufferedAtTime ? toISO(record.lastBufferedAtTime) : null,
        observedTimezone: record.observedTimezone || null,
        metadata: record.metadata ? JSON.stringify(record.metadata) : null,
        supersededBy: record.supersededBy ?? null,
        createdAt: toISO(record.createdAt),
        updatedAt: toISO(record.updatedAt),
      },
    });
  }

  async updateActiveObservations(input: UpdateActiveObservationsInput): Promise<void> {
    assertActiveObservationsApplied(await this.commitActiveObservations(input), input.id);
  }

  async commitActiveObservations(input: UpdateActiveObservationsInput): Promise<UpdateActiveObservationsResult> {
    // A server deployed before commit results existed returns nothing for a completed write.
    const result = await this.#dbFor(undefined, 'commitActiveObservations').omUpdateActive<
      UpdateActiveObservationsResult | undefined
    >({
      id: input.id,
      observations: input.observations,
      tokenCount: input.tokenCount,
      lastObservedAt: toISO(input.lastObservedAt),
      observedMessageIds: input.observedMessageIds ?? null,
      updatedAt: new Date().toISOString(),
      ...(input.expectedActiveObservations !== undefined
        ? { expectedActiveObservations: input.expectedActiveObservations }
        : {}),
    });
    return result ?? { applied: true };
  }

  async updateBufferedObservations(input: UpdateBufferedObservationsInput): Promise<void> {
    await this.appendBufferedObservations(input);
  }

  async appendBufferedObservations(input: UpdateBufferedObservationsInput): Promise<UpdateBufferedObservationsResult> {
    const chunk: SerializedOMChunk = {
      id: `ombuf-${crypto.randomUUID()}`,
      cycleId: input.chunk.cycleId,
      observations: input.chunk.observations,
      tokenCount: input.chunk.tokenCount,
      messageIds: input.chunk.messageIds,
      messageTokens: input.chunk.messageTokens,
      lastObservedAt: toISO(input.chunk.lastObservedAt),
      createdAt: new Date().toISOString(),
      suggestedContinuation: input.chunk.suggestedContinuation,
      currentTask: input.chunk.currentTask,
      threadTitle: input.chunk.threadTitle,
      extractedValues: input.chunk.extractedValues,
      extractionFailures: input.chunk.extractionFailures,
    };

    const result = await this.#dbFor(undefined, 'appendBufferedObservations').omAppendBufferedChunk<
      UpdateBufferedObservationsResult | undefined
    >({
      id: input.id,
      chunk,
      lastBufferedAtTime: input.lastBufferedAtTime ? toISO(input.lastBufferedAtTime) : undefined,
      updatedAt: new Date().toISOString(),
    });
    return result ?? { persisted: true, recordId: input.id };
  }

  async swapBufferedToActive(input: SwapBufferedToActiveInput): Promise<SwapBufferedToActiveResult> {
    return this.#dbFor(undefined, 'swapBufferedToActive').omSwapBuffered<SwapBufferedToActiveResult>({
      id: input.id,
      activationRatio: input.activationRatio,
      messageTokensThreshold: input.messageTokensThreshold,
      currentPendingTokens: input.currentPendingTokens,
      forceMaxActivation: input.forceMaxActivation,
      lastObservedAt: input.lastObservedAt ? toISO(input.lastObservedAt) : undefined,
      bufferedChunks: Array.isArray(input.bufferedChunks)
        ? input.bufferedChunks.map(chunk => serializeOMChunk(chunk))
        : undefined,
      now: new Date().toISOString(),
    });
  }

  /** The caller's snapshot as the server's rollover ops expect it. */
  #serializeCurrentRecord(currentRecord: ObservationalMemoryRecord): SerializedOMCurrentRecord {
    return {
      id: currentRecord.id,
      lookupKey: this.getOMKey(currentRecord.threadId, currentRecord.resourceId),
      scope: currentRecord.scope,
      threadId: currentRecord.threadId || null,
      resourceId: currentRecord.resourceId,
      config: JSON.stringify(currentRecord.config ?? {}),
      metadata: currentRecord.metadata ? JSON.stringify(currentRecord.metadata) : null,
      observedTimezone: currentRecord.observedTimezone || null,
      lastObservedAt: currentRecord.lastObservedAt ? toISO(currentRecord.lastObservedAt) : null,
      totalTokensObserved: currentRecord.totalTokensObserved,
      generationCount: currentRecord.generationCount,
      activeObservations: currentRecord.activeObservations ?? '',
      observationTokenCount: currentRecord.observationTokenCount ?? 0,
      bufferedReflection: currentRecord.bufferedReflection ?? null,
      reflectedObservationLineCount: currentRecord.reflectedObservationLineCount ?? null,
    };
  }

  async createReflectionGeneration(input: CreateReflectionGenerationInput): Promise<ObservationalMemoryRecord> {
    // The server builds the next generation from the stored record and retires it in one mutation.
    const doc = await this.#dbFor(undefined, 'createReflectionGeneration').omCreateReflectionGeneration<StoredOMRecord>(
      {
        currentRecord: this.#serializeCurrentRecord(input.currentRecord),
        newId: input.newRecordId ?? crypto.randomUUID(),
        reflection: input.reflection,
        tokenCount: input.tokenCount,
        now: new Date().toISOString(),
      },
    );
    // No stored record: nothing was created.
    return doc ? parseStoredOMRecord(doc) : input.currentRecord;
  }

  async updateBufferedReflection(input: UpdateBufferedReflectionInput): Promise<void> {
    await this.#dbFor(undefined, 'updateBufferedReflection').omUpdateBufferedReflection({
      id: input.id,
      reflection: input.reflection,
      tokenCount: input.tokenCount,
      inputTokenCount: input.inputTokenCount,
      reflectedObservationLineCount: input.reflectedObservationLineCount,
      updatedAt: new Date().toISOString(),
    });
  }

  async swapBufferedReflectionToActive(input: SwapBufferedReflectionToActiveInput): Promise<ObservationalMemoryRecord> {
    const doc = await this.#dbFor(undefined, 'swapBufferedReflectionToActive').omSwapBufferedReflection<StoredOMRecord>(
      {
        currentRecord: this.#serializeCurrentRecord(input.currentRecord),
        newId: input.newRecordId ?? crypto.randomUUID(),
        tokenCount: input.tokenCount,
        now: new Date().toISOString(),
      },
    );
    // No stored record: nothing was created.
    if (!doc) return input.currentRecord;
    const record = parseStoredOMRecord(doc);
    // Set by the server only on a generation created after it checked the snapshot's buffer.
    return doc.bufferedReflectionVerified === true ? { ...record, bufferedReflectionVerified: true } : record;
  }

  async setReflectingFlag(id: string, isReflecting: boolean): Promise<void> {
    const found = await this.#db.patch({
      tableName: TABLE_OBSERVATIONAL_MEMORY,
      id,
      record: { isReflecting, updatedAt: new Date() },
    });
    if (!found) {
      throw this.omRecordNotFound('SET_REFLECTING_FLAG', id);
    }
  }

  async setObservingFlag(id: string, isObserving: boolean): Promise<void> {
    const found = await this.#db.patch({
      tableName: TABLE_OBSERVATIONAL_MEMORY,
      id,
      record: { isObserving, updatedAt: new Date() },
    });
    if (!found) {
      throw this.omRecordNotFound('SET_OBSERVING_FLAG', id);
    }
  }

  async setBufferingObservationFlag(id: string, isBuffering: boolean, lastBufferedAtTokens?: number): Promise<void> {
    // The server redirects a retired id to the head.
    await this.#db.omSetBufferingObservationFlag({
      id,
      isBuffering,
      ...(lastBufferedAtTokens !== undefined ? { lastBufferedAtTokens } : {}),
      updatedAt: new Date().toISOString(),
    });
  }

  async setBufferingReflectionFlag(id: string, isBuffering: boolean): Promise<void> {
    const found = await this.#db.patch({
      tableName: TABLE_OBSERVATIONAL_MEMORY,
      id,
      record: { isBufferingReflection: isBuffering, updatedAt: new Date() },
    });
    if (!found) {
      throw this.omRecordNotFound('SET_BUFFERING_REFLECTION_FLAG', id);
    }
  }

  async setPendingMessageTokens(id: string, tokenCount: number): Promise<void> {
    if (typeof tokenCount !== 'number' || !Number.isFinite(tokenCount) || tokenCount < 0) {
      throw new MastraError({
        id: createStorageErrorId('CONVEX', 'SET_PENDING_MESSAGE_TOKENS', 'INVALID_INPUT'),
        text: `Invalid tokenCount: must be a finite non-negative number, got ${tokenCount}`,
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        details: { id, tokenCount },
      });
    }

    // The server redirects a retired id to the head.
    await this.#db.omSetPendingMessageTokens({ id, tokenCount, updatedAt: new Date().toISOString() });
  }

  async clearObservationalMemory(threadId: string | null, resourceId: string): Promise<void> {
    const lookupKey = this.getOMKey(threadId, resourceId);
    const docs = await this.#db.queryTable<StoredOMRecord>(TABLE_OBSERVATIONAL_MEMORY, [
      { field: 'lookupKey', value: lookupKey },
    ]);
    await this.#db.deleteMany(
      TABLE_OBSERVATIONAL_MEMORY,
      docs.map(doc => doc.id),
    );
  }

  async updateObservationalMemoryConfig(input: UpdateObservationalMemoryConfigInput): Promise<void> {
    await this.#db.omUpdateConfig({
      id: input.id,
      config: JSON.stringify(input.config ?? {}),
      updatedAt: new Date().toISOString(),
    });
  }
}
