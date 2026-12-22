import { withBufferedReflectionVerified } from '@internal/core/memory';
import { MessageList } from '../../../agent/message-list';
import type { MastraDBMessage, StorageThreadType } from '../../../memory/types';
import { normalizePerPage, calculatePagination } from '../../base';
import { matchesRunFence, resolveRunFence, RunFenceConflictError } from '../../run-fencing';
import type { RunFence } from '../../run-fencing';
import type {
  StorageMessageType,
  StorageResourceType,
  ThreadOrderBy,
  ThreadSortDirection,
  StorageListMessagesInput,
  StorageListMessagesByResourceIdInput,
  StorageListMessagesOutput,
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
  UpdateActiveObservationsResult,
  UpdateBufferedObservationsInput,
  UpdateBufferedObservationsResult,
  UpdateBufferedReflectionInput,
  SwapBufferedToActiveInput,
  SwapBufferedToActiveResult,
  SwapBufferedReflectionToActiveInput,
  CreateReflectionGenerationInput,
  UpdateObservationalMemoryConfigInput,
} from '../../types';
import {
  filterByDateRange,
  jsonValueEquals,
  safelyParseJSON,
  storageMessageMatchesMetadataFilter,
  validateStorageMetadataFilter,
} from '../../utils';
import { recordInMemoryBacking } from '../inmemory-backing';
import type { InMemoryDB } from '../inmemory-db';
import { MemoryStorage } from './base';
import type { PendingSignalEnqueueResult } from './base';
import {
  assertActiveObservationsApplied,
  compareObservationalMemoryHeadOrder,
  isAppendOnlySince,
  isBufferedChunkCoveredByCursor,
  isBufferedReflectionUnchangedSince,
  maxObservationCursor,
  planReflectionGenerationText,
} from './observational-memory-lifecycle';
import {
  assertNotQueueThreadId,
  isQueueThreadId,
  pendingQueueThreadId,
  queuedQueueThreadId,
  takenQueueThreadId,
} from './queue-thread';

type MessageRow = InMemoryDB['messages'] extends Map<string, infer Row> ? Row : never;

function compareSignalRows(a: MessageRow, b: MessageRow): number {
  const byCreatedAt = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
  if (byCreatedAt !== 0) return byCreatedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function toStorageMessage(message: MastraDBMessage): StorageMessageType {
  return {
    id: message.id,
    thread_id: message.threadId || '',
    content: JSON.stringify(message.content),
    role: message.role || 'user',
    type: message.type || 'text',
    createdAt: message.createdAt,
    resourceId: message.resourceId || null,
  };
}

export class InMemoryMemory extends MemoryStorage {
  override readonly supportsPartialThreadUpdate: boolean = true;
  readonly supportsObservationalMemory = true;
  readonly supportsObservationalMemoryHistorySearch = true;
  override readonly supportsPendingSignals: boolean = true;
  private db: InMemoryDB;

  constructor({ db }: { db: InMemoryDB }) {
    super();
    this.db = db;
    recordInMemoryBacking(this, db);
  }

  override get pendingSignalsSharedAcrossProcesses(): boolean {
    return false;
  }

  async dangerouslyClearAll(): Promise<void> {
    this.db.threads.clear();
    this.db.messages.clear();
    this.db.signalRunIds.clear();
    this.db.resources.clear();
    this.db.observationalMemory.clear();
    this.db.runFences.clear();
  }

  // Fence checks and the writes they guard run without awaiting in between,
  // which makes each fenced write atomic on the single JS thread.

  supportsRunFencing(): boolean {
    return true;
  }

  private assertFence(explicit: RunFence | undefined, operation: string): void {
    const fence = resolveRunFence(this, explicit);
    if (fence && !matchesRunFence(this.db.runFences.get(fence.runId), fence)) {
      throw new RunFenceConflictError(fence, operation);
    }
  }

  async raiseRunFence(fence: RunFence): Promise<boolean> {
    return this.raiseFence(fence);
  }

  /** {@link raiseRunFence} without awaiting, so a caller can make it part of one atomic step. */
  private raiseFence(fence: RunFence): boolean {
    if (!this.canRaiseFence(fence)) return false;
    // Every write un-retires the fence.
    this.db.runFences.set(fence.runId, { generation: fence.generation, ownerId: fence.ownerId });
    return true;
  }

  /** Whether {@link raiseFence} would accept `fence`, changing nothing: no fence, an older one, or `fence` itself. */
  private canRaiseFence(fence: RunFence): boolean {
    const current = this.db.runFences.get(fence.runId);
    return !current || current.generation < fence.generation || matchesRunFence(current, fence);
  }

  // This store has no retention: retiring marks the fence so that `tryAdmitSignalRun` refuses an execution that
  // already settled, and nothing is ever pruned.
  async retireRunFence(fence: RunFence): Promise<boolean> {
    const current = this.db.runFences.get(fence.runId);
    if (!current || !matchesRunFence(current, fence)) return false;
    current.retired = true;
    return true;
  }

  async getThreadById({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId?: string;
  }): Promise<StorageThreadType | null> {
    const thread = this.db.threads.get(threadId);
    if (!thread || (resourceId !== undefined && thread.resourceId !== resourceId)) return null;
    return { ...thread, metadata: thread.metadata ? { ...thread.metadata } : thread.metadata };
  }

  async saveThread({ thread, fence }: { thread: StorageThreadType; fence?: RunFence }): Promise<StorageThreadType> {
    assertNotQueueThreadId(thread.id, 'saveThread');
    this.assertFence(fence, 'saveThread');
    const key = thread.id;
    this.db.threads.set(key, thread);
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
    this.assertFence(fence, 'updateThread');
    const thread = this.db.threads.get(id);

    if (!thread) {
      throw new Error(`Thread with id ${id} not found`);
    }

    if (thread) {
      if (title !== undefined) thread.title = title;
      thread.metadata = { ...thread.metadata, ...metadata };
      thread.updatedAt = new Date();
    }
    return thread;
  }

  async deleteThread({ threadId }: { threadId: string }): Promise<void> {
    // No thread has a reserved id; deleting by it would remove another thread's queued signals.
    if (isQueueThreadId(threadId)) return;
    this.db.threads.delete(threadId);
    this.db.signalRunIds.delete(threadId);

    const pendingThreadId = pendingQueueThreadId(threadId);
    const takenThreadId = takenQueueThreadId(threadId);
    const queuedThreadId = queuedQueueThreadId(threadId);
    this.db.messages.forEach((msg, key) => {
      if (
        msg.thread_id === threadId ||
        msg.thread_id === pendingThreadId ||
        msg.thread_id === takenThreadId ||
        msg.thread_id === queuedThreadId
      ) {
        this.db.messages.delete(key);
      }
    });
  }

  async listMessages({
    threadId,
    resourceId: optionalResourceId,
    include,
    filter,
    perPage: perPageInput,
    page = 0,
    orderBy,
  }: StorageListMessagesInput): Promise<StorageListMessagesOutput> {
    const metadataFilter = validateStorageMetadataFilter(filter?.metadata);
    // Normalize threadId to array
    const threadIds = Array.isArray(threadId) ? threadId : [threadId];

    if (threadIds.length === 0 || threadIds.some(id => !id.trim())) {
      throw new Error('threadId must be a non-empty string or array of non-empty strings');
    }
    for (const id of threadIds) assertNotQueueThreadId(id, 'listMessages');

    const threadIdSet = new Set(threadIds);

    const { field, direction } = this.parseOrderBy(orderBy, 'ASC');

    // Normalize perPage for query (false → MAX_SAFE_INTEGER, 0 → 0, undefined → 40)
    const perPage = normalizePerPage(perPageInput, 40);

    if (page < 0) {
      throw new Error('page must be >= 0');
    }

    // Prevent unreasonably large page values that could cause performance issues
    const maxOffset = Number.MAX_SAFE_INTEGER / 2;
    if (page * perPage > maxOffset) {
      throw new Error('page value too large');
    }

    // Calculate offset from page
    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);

    // When perPage is 0 with no includes, there's nothing to return.
    if (perPage === 0 && (!include || include.length === 0)) {
      return { messages: [], total: 0, page, perPage: perPageForResponse, hasMore: false };
    }

    // Step 1: Get messages matching threadId(s) and optionally resourceId
    let threadMessages = Array.from(this.db.messages.values()).filter(msg => {
      // Message must be in one of the specified threads
      if (threadIdSet && !threadIdSet.has(msg.thread_id)) return false;
      // If optionalResourceId provided, message must match it
      if (optionalResourceId && msg.resourceId !== optionalResourceId) return false;
      return true;
    });

    // Apply date filtering
    threadMessages = filterByDateRange(threadMessages, (msg: any) => new Date(msg.createdAt), filter?.dateRange);
    threadMessages = threadMessages.filter(message =>
      storageMessageMatchesMetadataFilter(message.content, metadataFilter),
    );

    // Sort thread messages before pagination
    threadMessages.sort((a: any, b: any) => {
      const isDateField = field === 'createdAt' || field === 'updatedAt';
      const aValue = isDateField ? new Date(a[field]).getTime() : a[field];
      const bValue = isDateField ? new Date(b[field]).getTime() : b[field];

      if (typeof aValue === 'number' && typeof bValue === 'number') {
        return direction === 'ASC' ? aValue - bValue : bValue - aValue;
      }
      return direction === 'ASC'
        ? String(aValue).localeCompare(String(bValue))
        : String(bValue).localeCompare(String(aValue));
    });

    // Get total count of thread messages (for pagination metadata). When
    // perPage is 0, the count query is skipped so the response total is 0.
    const totalThreadMessages = perPage === 0 ? 0 : threadMessages.length;

    // Apply pagination to thread messages. When perPage is 0, skip the main
    // pagination entirely so only included messages are returned.
    const paginatedThreadMessages = perPage === 0 ? [] : threadMessages.slice(offset, offset + perPage);

    // Convert paginated thread messages to MastraDBMessage
    const messages: MastraDBMessage[] = [];
    const messageIds = new Set<string>();

    for (const msg of paginatedThreadMessages) {
      const convertedMessage = this.parseStoredMessage(msg);
      messages.push(convertedMessage);
      messageIds.add(msg.id);
    }

    // Step 2: Add included messages with context (if any), excluding duplicates.
    // The main filter above treats an empty resourceId as "no resource scope", so the
    // include lookup is given the same meaning instead of scoping to the empty string.
    for (const message of this.resolveIncludedMessages({ include, resourceId: optionalResourceId || undefined })) {
      if (messageIds.has(message.id)) continue;
      messages.push(this.parseStoredMessage(message));
      messageIds.add(message.id);
    }

    // Sort all messages (paginated + included) for final output
    messages.sort((a: any, b: any) => {
      const isDateField = field === 'createdAt' || field === 'updatedAt';
      const aValue = isDateField ? new Date(a[field]).getTime() : a[field];
      const bValue = isDateField ? new Date(b[field]).getTime() : b[field];

      if (typeof aValue === 'number' && typeof bValue === 'number') {
        return direction === 'ASC' ? aValue - bValue : bValue - aValue;
      }
      return direction === 'ASC'
        ? String(aValue).localeCompare(String(bValue))
        : String(bValue).localeCompare(String(aValue));
    });

    // Calculate hasMore
    let hasMore;
    if (perPage === 0) {
      // perPage=0 fast path skips pagination entirely
      hasMore = false;
    } else if (metadataFilter) {
      hasMore = offset + paginatedThreadMessages.length < totalThreadMessages;
    } else if (include && include.length > 0) {
      // Include can return matching messages beyond the pagination window, so there are no
      // more pages once every matching message has been returned. Included messages that
      // don't match the query aren't part of the total, so they don't count.
      const matchingIds = new Set(threadMessages.map(m => m.id));
      const allMatchingReturned = messages.filter(m => matchingIds.has(m.id)).length >= totalThreadMessages;
      hasMore = !allMatchingReturned && offset + perPage < totalThreadMessages;
    } else {
      // Standard pagination: check if there are more pages
      hasMore = offset + perPage < totalThreadMessages;
    }

    return {
      messages,
      total: totalThreadMessages,
      page,
      perPage: perPageForResponse,
      hasMore,
    };
  }

  /**
   * Resolves `include` entries to their target message plus the requested context window.
   * The thread is discovered from the target message itself so cross-thread includes work,
   * but the resource scope of the query is always honoured: when a `resourceId` is given,
   * neither the target nor its neighbours may belong to another resource.
   */
  private resolveIncludedMessages({
    include,
    resourceId,
  }: {
    include: StorageListMessagesInput['include'];
    resourceId?: string;
  }): StorageMessageType[] {
    if (!include || include.length === 0) return [];

    const resolved: StorageMessageType[] = [];
    const resolvedIds = new Set<string>();
    const hasResourceScope = resourceId !== undefined;

    for (const includeItem of include) {
      // Found by message id, so without a resource scope a queued row named here is returned as stored.
      const targetMessage = this.db.messages.get(includeItem.id);
      if (!targetMessage) continue;
      if (hasResourceScope && targetMessage.resourceId !== resourceId) continue;

      const contextWindow = Array.from(this.db.messages.values())
        .filter(
          msg => msg.thread_id === targetMessage.thread_id && (!hasResourceScope || msg.resourceId === resourceId),
        )
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

      const targetIndex = contextWindow.findIndex(msg => msg.id === includeItem.id);
      if (targetIndex === -1) continue;

      const startIndex = Math.max(0, targetIndex - (includeItem.withPreviousMessages ?? 0));
      const endIndex = targetIndex + (includeItem.withNextMessages ?? 0) + 1;

      for (const message of contextWindow.slice(startIndex, endIndex)) {
        if (resolvedIds.has(message.id)) continue;
        resolved.push(message);
        resolvedIds.add(message.id);
      }
    }

    return resolved;
  }

  async listMessagesByResourceId({
    resourceId,
    include,
    filter,
    perPage: perPageInput,
    page = 0,
    orderBy,
  }: StorageListMessagesByResourceIdInput): Promise<StorageListMessagesOutput> {
    const metadataFilter = validateStorageMetadataFilter(filter?.metadata);
    const { field, direction } = this.parseOrderBy(orderBy, 'ASC');

    // Normalize perPage for query (false → MAX_SAFE_INTEGER, 0 → 0, undefined → 40)
    const perPage = normalizePerPage(perPageInput, 40);

    if (page < 0) {
      throw new Error('page must be >= 0');
    }

    // Prevent unreasonably large page values that could cause performance issues
    const maxOffset = Number.MAX_SAFE_INTEGER / 2;
    if (page * perPage > maxOffset) {
      throw new Error('page value too large');
    }

    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);

    // Get all messages matching the resourceId (across all threads)
    let messages = Array.from(this.db.messages.values()).filter(msg => msg.resourceId === resourceId);

    // Apply date filtering
    messages = filterByDateRange(messages, (msg: any) => new Date(msg.createdAt), filter?.dateRange);
    messages = messages.filter(message => storageMessageMatchesMetadataFilter(message.content, metadataFilter));

    // Sort messages
    messages.sort((a: any, b: any) => {
      const isDateField = field === 'createdAt' || field === 'updatedAt';
      const aValue = isDateField ? new Date(a[field]).getTime() : a[field];
      const bValue = isDateField ? new Date(b[field]).getTime() : b[field];

      if (typeof aValue === 'number' && typeof bValue === 'number') {
        return direction === 'ASC' ? aValue - bValue : bValue - aValue;
      }
      return direction === 'ASC'
        ? String(aValue).localeCompare(String(bValue))
        : String(bValue).localeCompare(String(aValue));
    });

    // Get total count for pagination
    const total = messages.length;

    // Apply pagination
    const paginatedMessages = messages.slice(offset, offset + perPage);

    const hasMore = offset + paginatedMessages.length < total;

    // Add included messages with context, excluding duplicates. The include lookup is
    // scoped to this resource, so it can never pull in another resource's messages.
    const paginatedIds = new Set(paginatedMessages.map(m => m.id));
    const includedMessages = this.resolveIncludedMessages({ include, resourceId }).filter(
      message => !paginatedIds.has(message.id),
    );

    const list = new MessageList().add(
      [...paginatedMessages, ...includedMessages].map(m => this.parseStoredMessage(m)),
      'memory',
    );

    // Sort all messages (paginated + included) for final output
    const finalMessages = list.get.all.db();
    finalMessages.sort((a: any, b: any) => {
      const isDateField = field === 'createdAt' || field === 'updatedAt';
      const aValue = isDateField ? new Date(a[field]).getTime() : a[field];
      const bValue = isDateField ? new Date(b[field]).getTime() : b[field];

      if (typeof aValue === 'number' && typeof bValue === 'number') {
        return direction === 'ASC' ? aValue - bValue : bValue - aValue;
      }
      return direction === 'ASC'
        ? String(aValue).localeCompare(String(bValue))
        : String(bValue).localeCompare(String(aValue));
    });

    return {
      messages: finalMessages,
      total,
      page,
      perPage: perPageForResponse,
      hasMore,
    };
  }

  protected parseStoredMessage(message: StorageMessageType): MastraDBMessage {
    const { resourceId, content, role, thread_id, ...rest } = message;

    // Parse content using safelyParseJSON utility
    let parsedContent = safelyParseJSON(content);

    // If the result is a plain string (V1 format), wrap it in V2 structure
    if (typeof parsedContent === 'string') {
      parsedContent = {
        format: 2,
        content: parsedContent,
        parts: [{ type: 'text', text: parsedContent }],
      };
    }

    return {
      ...rest,
      threadId: thread_id,
      ...(message.resourceId && { resourceId: message.resourceId }),
      content: parsedContent,
      role: role as MastraDBMessage['role'],
    } satisfies MastraDBMessage;
  }

  async listMessagesById({ messageIds }: { messageIds: string[] }): Promise<{ messages: MastraDBMessage[] }> {
    // Queued rows come back too, with their reserved `threadId`; no read by id filters them.
    const rawMessages = messageIds
      .map(id => this.db.messages.get(id))
      .filter((message): message is MessageRow => !!message);

    const list = new MessageList().add(
      rawMessages.map(m => this.parseStoredMessage(m)),
      'memory',
    );
    return { messages: list.get.all.db() };
  }

  async saveMessages(args: {
    messages: MastraDBMessage[];
    fence?: RunFence;
  }): Promise<{ messages: MastraDBMessage[] }> {
    const { messages } = args;
    for (const message of messages) assertNotQueueThreadId(message.threadId, 'saveMessages');
    this.assertFence(args.fence, 'saveMessages');
    // Simulate error handling for testing - check before saving
    if (messages.some(msg => msg.id === 'error-message' || msg.resourceId === null)) {
      throw new Error('Simulated error for testing');
    }

    // Update thread timestamps for each unique threadId
    const threadIds = new Set(messages.map(msg => msg.threadId).filter((id): id is string => Boolean(id)));
    for (const threadId of threadIds) {
      const thread = this.db.threads.get(threadId);
      if (thread) {
        thread.updatedAt = new Date();
      }
    }

    for (const message of messages) {
      this.db.messages.set(message.id, toStorageMessage(message));
    }

    const list = new MessageList().add(messages, 'memory');
    return { messages: list.get.all.db() };
  }

  async updateMessages(args: {
    messages: (Partial<MastraDBMessage> & { id: string })[];
    fence?: RunFence;
  }): Promise<MastraDBMessage[]> {
    for (const update of args.messages) assertNotQueueThreadId(update.threadId, 'updateMessages');
    this.assertFence(args.fence, 'updateMessages');
    const updatedMessages: MastraDBMessage[] = [];
    for (const update of args.messages) {
      const storageMsg = this.db.messages.get(update.id);
      if (!storageMsg || isQueueThreadId(storageMsg.thread_id)) continue;

      // Track old threadId for possible move
      const oldThreadId = storageMsg.thread_id;
      const newThreadId = update.threadId || oldThreadId;
      let threadIdChanged = false;
      if (update.threadId && update.threadId !== oldThreadId) {
        threadIdChanged = true;
      }

      // Update fields
      if (update.role !== undefined) storageMsg.role = update.role;
      if (update.type !== undefined) storageMsg.type = update.type;
      if (update.createdAt !== undefined) storageMsg.createdAt = update.createdAt;
      if (update.resourceId !== undefined) storageMsg.resourceId = update.resourceId;
      // Deep merge content if present
      if (update.content !== undefined) {
        let oldContent = safelyParseJSON(storageMsg.content);
        let newContent = update.content;
        if (typeof newContent === 'object' && typeof oldContent === 'object') {
          // Deep merge for metadata/content fields
          newContent = { ...oldContent, ...newContent };
          if (oldContent.metadata && newContent.metadata) {
            newContent.metadata = { ...oldContent.metadata, ...newContent.metadata };
          }
        }
        storageMsg.content = JSON.stringify(newContent);
      }
      // Handle threadId change
      if (threadIdChanged) {
        storageMsg.thread_id = newThreadId;
        // Update updatedAt for both threads, ensuring strictly greater and not equal
        const base = Date.now();
        let oldThreadNewTime: number | undefined;
        const oldThread = this.db.threads.get(oldThreadId);
        if (oldThread) {
          const prev = new Date(oldThread.updatedAt).getTime();
          oldThreadNewTime = Math.max(base, prev + 1);
          oldThread.updatedAt = new Date(oldThreadNewTime);
        }
        const newThread = this.db.threads.get(newThreadId);
        if (newThread) {
          const prev = new Date(newThread.updatedAt).getTime();
          let newThreadNewTime = Math.max(base + 1, prev + 1);
          if (oldThreadNewTime !== undefined && newThreadNewTime <= oldThreadNewTime) {
            newThreadNewTime = oldThreadNewTime + 1;
          }
          newThread.updatedAt = new Date(newThreadNewTime);
        }
      } else {
        // Only update the thread's updatedAt if not a move
        const thread = this.db.threads.get(oldThreadId);
        if (thread) {
          const prev = new Date(thread.updatedAt).getTime();
          let newTime = Date.now();
          if (newTime <= prev) newTime = prev + 1;
          thread.updatedAt = new Date(newTime);
        }
      }
      // Save the updated message
      this.db.messages.set(update.id, storageMsg);
      // Return as MastraDBMessage
      updatedMessages.push({
        id: storageMsg.id,
        threadId: storageMsg.thread_id,
        content: safelyParseJSON(storageMsg.content),
        role: storageMsg.role === 'user' || storageMsg.role === 'assistant' ? storageMsg.role : 'user',
        type: storageMsg.type,
        createdAt: storageMsg.createdAt,
        resourceId: storageMsg.resourceId === null ? undefined : storageMsg.resourceId,
      });
    }
    return updatedMessages;
  }

  async deleteMessages(messageIds: string[], options?: { fence?: RunFence }): Promise<void> {
    this.assertFence(options?.fence, 'deleteMessages');
    if (!messageIds || messageIds.length === 0) {
      return;
    }

    // Collect thread IDs to update
    const threadIds = new Set<string>();

    for (const messageId of messageIds) {
      const message = this.db.messages.get(messageId);
      // A queued signal is not a message; `cancelPendingSignals` removes a pending one.
      if (message && isQueueThreadId(message.thread_id)) continue;
      if (message && message.thread_id) {
        threadIds.add(message.thread_id);
      }
      // Delete the message
      this.db.messages.delete(messageId);
    }

    // Update thread timestamps
    const now = new Date();
    for (const threadId of threadIds) {
      const thread = this.db.threads.get(threadId);
      if (thread) {
        thread.updatedAt = now;
      }
    }
  }

  async listThreads(args: StorageListThreadsInput): Promise<StorageListThreadsOutput> {
    const { page = 0, perPage: perPageInput, orderBy, filter } = args;
    const { field, direction } = this.parseOrderBy(orderBy);

    // Validate pagination input before normalization
    // This ensures page === 0 when perPageInput === false
    this.validatePaginationInput(page, perPageInput ?? 100);

    const perPage = normalizePerPage(perPageInput, 100);

    // Start with all threads
    let threads = Array.from(this.db.threads.values());

    // Apply resourceId filter if provided
    if (filter?.resourceId) {
      threads = threads.filter((t: any) => t.resourceId === filter.resourceId);
    }

    // Validate metadata keys before filtering
    this.validateMetadataKeys(filter?.metadata);

    // Apply metadata filter if provided (AND logic - all key-value pairs must match)
    if (filter?.metadata && Object.keys(filter.metadata).length > 0) {
      threads = threads.filter(thread => {
        if (!thread.metadata) return false;
        return Object.entries(filter.metadata!).every(([key, value]) => jsonValueEquals(thread.metadata![key], value));
      });
    }

    const sortedThreads = this.sortThreads(threads, field, direction);
    const clonedThreads = sortedThreads.map(thread => ({
      ...thread,
      metadata: thread.metadata ? { ...thread.metadata } : thread.metadata,
    })) as StorageThreadType[];

    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);

    return {
      threads: clonedThreads.slice(offset, offset + perPage),
      total: clonedThreads.length,
      page,
      perPage: perPageForResponse,
      hasMore: offset + perPage < clonedThreads.length,
    };
  }

  async getResourceById({ resourceId }: { resourceId: string }): Promise<StorageResourceType | null> {
    const resource = this.db.resources.get(resourceId);
    return resource
      ? { ...resource, metadata: resource.metadata ? { ...resource.metadata } : resource.metadata }
      : null;
  }

  async saveResource({ resource }: { resource: StorageResourceType }): Promise<StorageResourceType> {
    this.db.resources.set(resource.id, resource);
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
    this.assertFence(fence, 'updateResource');
    let resource = this.db.resources.get(resourceId);

    if (!resource) {
      // Create new resource if it doesn't exist
      resource = {
        id: resourceId,
        workingMemory,
        metadata: metadata || {},
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    } else {
      resource = {
        ...resource,
        workingMemory: workingMemory !== undefined ? workingMemory : resource.workingMemory,
        metadata: {
          ...resource.metadata,
          ...metadata,
        },
        updatedAt: new Date(),
      };
    }

    this.db.resources.set(resourceId, resource);
    return resource;
  }

  async copyThread(args: StorageCloneThreadInput): Promise<StorageCopyThreadOutput> {
    const { sourceThreadId, newThreadId: providedThreadId, resourceId, title, metadata, options } = args;

    // Get the source thread
    const sourceThread = this.db.threads.get(sourceThreadId);
    if (!sourceThread) {
      throw new Error(`Source thread with id ${sourceThreadId} not found`);
    }

    // Use provided ID or generate a new one
    const newThreadId = providedThreadId || crypto.randomUUID();
    assertNotQueueThreadId(newThreadId, 'copyThread');

    // Check if the new thread ID already exists
    if (this.db.threads.has(newThreadId)) {
      throw new Error(`Thread with id ${newThreadId} already exists`);
    }

    // Get messages from the source thread
    let sourceMessages = Array.from(this.db.messages.values())
      .filter(msg => msg.thread_id === sourceThreadId)
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

    // Apply message filters if provided
    if (options?.messageFilter) {
      const { startDate, endDate, messageIds } = options.messageFilter;

      if (messageIds && messageIds.length > 0) {
        const messageIdSet = new Set(messageIds);
        sourceMessages = sourceMessages.filter(msg => messageIdSet.has(msg.id));
      }

      if (startDate) {
        sourceMessages = sourceMessages.filter(msg => new Date(msg.createdAt) >= startDate);
      }

      if (endDate) {
        sourceMessages = sourceMessages.filter(msg => new Date(msg.createdAt) <= endDate);
      }
    }

    // Apply message limit (take from the end to get most recent)
    if (options?.messageLimit && options.messageLimit > 0 && sourceMessages.length > options.messageLimit) {
      sourceMessages = sourceMessages.slice(-options.messageLimit);
    }

    const now = new Date();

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
      title: title || (sourceThread.title ? `Clone of ${sourceThread.title}` : undefined),
      metadata: {
        ...metadata,
        clone: cloneMetadata,
      },
      createdAt: now,
      updatedAt: now,
    };

    // Save the new thread
    this.db.threads.set(newThreadId, newThread);

    // Copy the raw storage rows under new IDs; payloads are never parsed here.
    const messageIdMap: Record<string, string> = {};
    for (const sourceMsg of sourceMessages) {
      const newMessageId = crypto.randomUUID();
      messageIdMap[sourceMsg.id] = newMessageId;

      this.db.messages.set(newMessageId, {
        id: newMessageId,
        thread_id: newThreadId,
        content: sourceMsg.content,
        role: sourceMsg.role,
        type: sourceMsg.type,
        createdAt: sourceMsg.createdAt,
        resourceId: resourceId || sourceMsg.resourceId,
      });
    }

    return { thread: newThread, messageIdMap };
  }

  // ============================================
  // Pending Agent Signals
  // Each method checks and writes without awaiting in between, so concurrent
  // calls are serialized on the single JS thread.
  // ============================================

  async setSignalRun({ threadId, runId }: { threadId: string; runId: string }): Promise<void> {
    assertNotQueueThreadId(threadId, 'setSignalRun');
    if (!this.db.threads.has(threadId)) return;
    const previous = this.db.signalRunIds.get(threadId);
    if (previous !== runId) this.releaseQueuedRows(threadId);
    this.db.signalRunIds.set(threadId, runId);
  }

  async getSignalRun({ threadId }: { threadId: string }): Promise<string | null> {
    assertNotQueueThreadId(threadId, 'getSignalRun');
    if (!this.db.threads.has(threadId)) return null;
    return this.db.signalRunIds.get(threadId) ?? null;
  }

  // Every check runs before the first write, and nothing is awaited in between, so a refusal changes nothing and no
  // other call on this store sees part of the step.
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
    if (predecessor?.fence.runId === fence.runId) throw new Error('A run cannot be its own predecessor');
    const current = this.db.runFences.get(fence.runId);
    if (!current || current.retired || !matchesRunFence(current, fence)) {
      throw new RunFenceConflictError(fence, 'tryAdmitSignalRun');
    }
    const thread = this.db.threads.get(threadId);
    const notFound = () => new Error(`Thread ${threadId} not found for resource ${resourceId}`);
    if (!thread) throw notFound();
    const holder = this.db.signalRunIds.get(threadId) ?? null;
    // Already the signal run (a retry of an admission that committed, or a resume of a run whose thread has since
    // moved to another resource): admitted with nothing checked or moved.
    if (holder === fence.runId) return { acquired: true };
    if (thread.resourceId !== resourceId) throw notFound();
    if (predecessor) {
      if (holder !== predecessor.fence.runId || !this.canRaiseFence(predecessor.fence)) {
        return { acquired: false, holder };
      }
    } else if (holder !== null) {
      return { acquired: false, holder };
    }

    const pendingId = pendingQueueThreadId(threadId);
    const takenId = takenQueueThreadId(threadId);
    const queuedId = queuedQueueThreadId(threadId);
    const consumed = new Set(predecessor?.consumedIds ?? []);
    // The inputs are checked as they will be once the predecessor is settled: its taken rows it did not consume go
    // back to pending, so they are available too.
    const inputs = [...new Set(inputIds)];
    const available = (id: string) => {
      const row = this.db.messages.get(id);
      if (!row) return false;
      if (row.thread_id === pendingId || row.thread_id === queuedId) return true;
      return !!predecessor && row.thread_id === takenId && !consumed.has(id);
    };
    if (!inputs.every(available)) return { acquired: false, holder, inputGone: true };

    if (predecessor) {
      this.raiseFence(predecessor.fence);
      // The predecessor's close: its consumed rows go, its other taken rows go back to pending.
      for (const row of [...this.db.messages.values()]) {
        if (row.thread_id !== takenId) continue;
        if (consumed.has(row.id)) this.db.messages.delete(row.id);
        else row.thread_id = pendingId;
      }
    }
    // Queued rows waited for a run that is gone, as with `setSignalRun`.
    this.releaseQueuedRows(threadId);
    this.db.signalRunIds.set(threadId, fence.runId);
    // After the settlement, so what it returned to pending waits too.
    if (resume) {
      for (const row of this.db.messages.values()) {
        if (row.thread_id === pendingId) row.thread_id = queuedId;
      }
    }
    // Last, after the settlement and the resume hold, so the inputs end up taken whatever moved them before.
    for (const id of inputs) this.db.messages.get(id)!.thread_id = takenId;
    return { acquired: true };
  }

  /** Rejects a claim or close that carries `fence` unless it is `runId`'s current memory fence. */
  private assertSignalRunFence(fence: RunFence | undefined, runId: string, operation: string): void {
    if (!fence) return;
    if (fence.runId !== runId || !matchesRunFence(this.db.runFences.get(runId), fence)) {
      throw new RunFenceConflictError(fence, operation);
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
    if (!message.threadId) throw new Error('Thread ID is required');
    if (!message.resourceId) throw new Error('Resource ID is required');
    assertNotQueueThreadId(message.threadId, 'enqueuePendingSignal');

    if (toRunId !== undefined) {
      const thread = this.db.threads.get(message.threadId);
      if (!thread || thread.resourceId !== message.resourceId) return 'thread-not-found';
      if (this.db.signalRunIds.get(message.threadId) !== toRunId) return 'run-closed';
    }
    if (this.db.messages.has(message.id)) return 'accepted';

    this.db.messages.set(message.id, {
      ...toStorageMessage(message),
      thread_id:
        queued && this.db.signalRunIds.has(message.threadId)
          ? queuedQueueThreadId(message.threadId)
          : pendingQueueThreadId(message.threadId),
      resourceId: null,
    });
    return 'accepted';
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
    this.assertSignalRunFence(fence, runId, 'claimPendingSignals');
    if (!this.db.threads.has(threadId) || this.db.signalRunIds.get(threadId) !== runId) return [];

    // Taken rows belong to the thread, not to a run. Without a fence, a second live run taking on this
    // thread is a bug outside storage that this does not guard against; with one, a run whose fence a
    // successor raised is refused above. Rows of a run that ended without its close come back here,
    // consumed ones included, instead of staying out of reach.
    const pendingThreadId = pendingQueueThreadId(threadId);
    const takenThreadId = takenQueueThreadId(threadId);
    const consumed = new Set(consumedIds);
    const claimed: MessageRow[] = [];
    for (const row of this.signalRowsOf(threadId)) {
      if (row.thread_id === pendingThreadId) row.thread_id = takenThreadId;
      if (!consumed.has(row.id)) claimed.push(row);
    }
    return this.toSignalMessages(threadId, claimed);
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
    this.assertSignalRunFence(fence, runId, 'closeSignalRun');
    // Taken rows belong to the thread. Only its signal run gives them back to pending; a later
    // close of an earlier run deletes what that run consumed. Without a fence, a second live run
    // taking on this thread is a bug outside storage that this does not guard against; with one, the
    // close is refused or changes nothing once the run lost the thread. The delete goes by id; ids are
    // assumed unique.
    const current = this.db.signalRunIds.get(threadId) === runId;
    // A fenced close of a run that is no longer the signal run deletes nothing: whoever moved the signal run on
    // (`tryAdmitSignalRun` with this run as predecessor) settled its rows, and a consumed id left under taken now
    // belongs to that successor.
    if (fence && !current) return;
    const pendingThreadId = pendingQueueThreadId(threadId);
    const takenThreadId = takenQueueThreadId(threadId);
    const consumed = new Set(consumedIds);
    for (const row of this.signalRowsOf(threadId)) {
      if (row.thread_id !== takenThreadId) continue;
      if (consumed.has(row.id)) this.db.messages.delete(row.id);
      else if (current) row.thread_id = pendingThreadId;
    }
    if (current) {
      this.releaseQueuedRows(threadId);
      this.db.signalRunIds.delete(threadId);
    }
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
    const signalRunId = this.db.signalRunIds.get(threadId);
    if (forRunId !== undefined && signalRunId !== undefined && signalRunId !== forRunId) return [];
    const cancellable = new Set([pendingQueueThreadId(threadId), queuedQueueThreadId(threadId)]);
    const cancelled: string[] = [];
    for (const id of ids) {
      const row = this.db.messages.get(id);
      if (!row || !cancellable.has(row.thread_id)) continue;
      this.db.messages.delete(id);
      cancelled.push(id);
    }
    return cancelled;
  }

  async listPendingSignals({ threadId }: { threadId: string }): Promise<MastraDBMessage[]> {
    assertNotQueueThreadId(threadId, 'listPendingSignals');
    const queuedThreadId = queuedQueueThreadId(threadId);
    return this.toSignalMessages(
      threadId,
      Array.from(this.db.messages.values()).filter(
        row => row.thread_id === pendingQueueThreadId(threadId) || row.thread_id === queuedThreadId,
      ),
    );
  }

  /** Moves the thread's queued rows to pending. */
  private releaseQueuedRows(threadId: string): void {
    const queuedThreadId = queuedQueueThreadId(threadId);
    const pendingThreadId = pendingQueueThreadId(threadId);
    for (const row of this.db.messages.values()) {
      if (row.thread_id === queuedThreadId) row.thread_id = pendingThreadId;
    }
  }

  /** The rows under the thread's pending and taken ids. */
  private signalRowsOf(threadId: string): MessageRow[] {
    const pendingThreadId = pendingQueueThreadId(threadId);
    const takenThreadId = takenQueueThreadId(threadId);
    return Array.from(this.db.messages.values()).filter(
      row => row.thread_id === pendingThreadId || row.thread_id === takenThreadId,
    );
  }

  /** Rows as the thread's messages, carrying the thread's current resource. */
  private toSignalMessages(threadId: string, rows: MessageRow[]): MastraDBMessage[] {
    const resourceId = this.db.threads.get(threadId)?.resourceId;
    return rows.sort(compareSignalRows).map(row => {
      const { resourceId: _stored, ...message } = this.parseStoredMessage(row);
      return { ...message, threadId, ...(resourceId && { resourceId }) };
    });
  }

  private sortThreads(threads: any[], field: ThreadOrderBy, direction: ThreadSortDirection): any[] {
    return threads.sort((a, b) => {
      const isDateField = field === 'createdAt' || field === 'updatedAt';
      const aValue = isDateField ? new Date(a[field]).getTime() : a[field];
      const bValue = isDateField ? new Date(b[field]).getTime() : b[field];

      if (typeof aValue === 'number' && typeof bValue === 'number') {
        const difference = direction === 'ASC' ? aValue - bValue : bValue - aValue;
        if (difference !== 0) return difference;
        const idOrder = a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        return direction === 'ASC' ? idOrder : -idOrder;
      }
      return direction === 'ASC'
        ? String(aValue).localeCompare(String(bValue))
        : String(bValue).localeCompare(String(aValue));
    });
  }

  // ============================================
  // Observational Memory Implementation
  // ============================================

  private getObservationalMemoryKey(threadId: string | null, resourceId: string): string {
    if (threadId) {
      return `thread:${threadId}`;
    }
    return `resource:${resourceId}`;
  }

  async getObservationalMemory(threadId: string | null, resourceId: string): Promise<ObservationalMemoryRecord | null> {
    return this.getObservationalMemoryHead(this.getObservationalMemoryKey(threadId, resourceId));
  }

  /** Head generation for a lookup key, by the canonical order (generationCount DESC, createdAt ASC, id ASC). */
  private getObservationalMemoryHead(key: string): ObservationalMemoryRecord | null {
    const records = this.db.observationalMemory.get(key);
    if (!records?.length) return null;
    return records.reduce((head, record) => (compareObservationalMemoryHeadOrder(record, head) < 0 ? record : head));
  }

  /**
   * Resolve a record id to the live record lifecycle writes should target: the record itself
   * while live, otherwise the head of its lookup key. Returns null when the id does not exist.
   */
  private resolveLiveObservationalMemoryRecord(id: string): ObservationalMemoryRecord | null {
    const record = this.findObservationalMemoryRecordById(id);
    if (!record || !record.supersededBy) return record;
    return this.getObservationalMemoryHead(this.getObservationalMemoryKey(record.threadId, record.resourceId));
  }

  async getObservationalMemoryHistory(
    threadId: string | null,
    resourceId: string,
    limit?: number,
    options?: ObservationalMemoryHistoryOptions,
  ): Promise<ObservationalMemoryRecord[]> {
    const key = this.getObservationalMemoryKey(threadId, resourceId);
    let records = this.db.observationalMemory.get(key) ?? [];

    if (options?.recordId !== undefined) {
      records = records.filter(r => r.id === options.recordId);
    }
    if (options?.from) {
      records = records.filter(r => r.createdAt >= options.from!);
    }
    if (options?.to) {
      records = records.filter(r => r.createdAt <= options.to!);
    }
    if (options?.groupId !== undefined) {
      const prefix = `<observation-group id="${options.groupId}"`;
      records = records.filter(
        r =>
          r.activeObservations.includes(prefix) ||
          (Array.isArray(r.bufferedObservationChunks) &&
            r.bufferedObservationChunks.some(chunk => chunk.observations?.includes(prefix))),
      );
    }
    if (options?.beforeGeneration !== undefined) {
      records = records.filter(r => r.generationCount < options.beforeGeneration!);
    }
    if (options?.afterGeneration !== undefined) {
      records = records.filter(r => r.generationCount > options.afterGeneration!);
    }
    const direction = options?.sortDirection === 'ASC' ? 1 : -1;
    records = [...records].sort(
      (a, b) =>
        direction * (a.generationCount - b.generationCount) ||
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.id.localeCompare(b.id),
    );
    if (options?.offset != null) {
      records = records.slice(options.offset);
    }

    return limit != null ? records.slice(0, limit) : records;
  }

  async initializeObservationalMemory(input: CreateObservationalMemoryInput): Promise<ObservationalMemoryRecord> {
    const { threadId, resourceId, scope, config, observedTimezone } = input;
    const key = this.getObservationalMemoryKey(threadId, resourceId);
    const existingHead = this.getObservationalMemoryHead(key);
    if (existingHead) return existingHead;
    const now = new Date();

    const record: ObservationalMemoryRecord = {
      // Never reused: a write addressed to a cleared record must not land on its successor.
      id: crypto.randomUUID(),
      scope,
      threadId,
      resourceId,
      // Timestamps at top level
      createdAt: now,
      updatedAt: now,
      // lastObservedAt starts undefined - all messages are "unobserved" initially
      // This ensures historical data (like LongMemEval fixtures) works correctly
      lastObservedAt: undefined,
      originType: 'initial',
      generationCount: 0,
      supersededBy: null,
      activeObservations: '',
      // Buffering (for async observation/reflection)
      bufferedObservations: undefined,
      bufferedReflection: undefined,
      // Message tracking
      // Note: Message ID tracking removed in favor of cursor-based lastObservedAt
      // Token tracking
      totalTokensObserved: 0,
      observationTokenCount: 0,
      pendingMessageTokens: 0,
      // State flags
      isReflecting: false,
      isObserving: false,
      isBufferingObservation: false,
      isBufferingReflection: false,
      lastBufferedAtTokens: 0,
      lastBufferedAtTime: null,
      // Configuration
      config,
      // Timezone used for observation date formatting
      observedTimezone,
      // Extensible metadata (optional)
      metadata: {},
    };

    // Add as first record (most recent)
    const existing = this.db.observationalMemory.get(key) ?? [];
    this.db.observationalMemory.set(key, [record, ...existing]);

    return record;
  }

  async insertObservationalMemoryRecord(record: ObservationalMemoryRecord): Promise<void> {
    // Every stored record reports liveness explicitly (`null` = live), like the other adapters.
    record.supersededBy ??= null;
    const key = this.getObservationalMemoryKey(record.threadId, record.resourceId);
    const existing = this.db.observationalMemory.get(key) ?? [];
    // Insert in order by generationCount descending (newest first)
    let inserted = false;
    for (let i = 0; i < existing.length; i++) {
      if (record.generationCount >= existing[i]!.generationCount) {
        existing.splice(i, 0, record);
        inserted = true;
        break;
      }
    }
    if (!inserted) existing.push(record);
    this.db.observationalMemory.set(key, existing);
  }

  async updateActiveObservations(input: UpdateActiveObservationsInput): Promise<void> {
    assertActiveObservationsApplied(await this.commitActiveObservations(input), input.id);
  }

  async commitActiveObservations(input: UpdateActiveObservationsInput): Promise<UpdateActiveObservationsResult> {
    this.assertFence(undefined, 'commitActiveObservations');
    const { id, observations, tokenCount, lastObservedAt, observedMessageIds } = input;
    const record = this.findObservationalMemoryRecordById(id);
    if (!record) {
      throw new Error(`Observational memory record not found: ${id}`);
    }
    if (record.supersededBy) {
      return { applied: false, reason: 'retired' };
    }
    if (
      input.expectedActiveObservations !== undefined &&
      input.expectedActiveObservations !== record.activeObservations
    ) {
      return { applied: false, reason: 'conflict' };
    }

    record.activeObservations = observations;
    record.observationTokenCount = tokenCount;
    record.totalTokensObserved += tokenCount;
    // Reset pending tokens since we've now observed them
    record.pendingMessageTokens = 0;

    // Update timestamps (top-level, not in metadata). The cursor never moves backward.
    record.lastObservedAt = maxObservationCursor(record.lastObservedAt, lastObservedAt);
    record.updatedAt = new Date();

    // Store observed message IDs as safeguard against re-observation
    if (observedMessageIds) {
      record.observedMessageIds = observedMessageIds;
    }
    return { applied: true };
  }

  async updateBufferedObservations(input: UpdateBufferedObservationsInput): Promise<void> {
    await this.appendBufferedObservations(input);
  }

  async appendBufferedObservations(input: UpdateBufferedObservationsInput): Promise<UpdateBufferedObservationsResult> {
    this.assertFence(undefined, 'appendBufferedObservations');
    const { id, chunk } = input;
    if (!this.findObservationalMemoryRecordById(id)) {
      throw new Error(`Observational memory record not found: ${id}`);
    }
    // A superseded id is redirected to the head generation.
    const record = this.resolveLiveObservationalMemoryRecord(id)!;

    const existingChunks = Array.isArray(record.bufferedObservationChunks) ? record.bufferedObservationChunks : [];
    if (
      existingChunks.some(existing => existing.cycleId === chunk.cycleId) ||
      isBufferedChunkCoveredByCursor(chunk.lastObservedAt, record.lastObservedAt)
    ) {
      return { persisted: false, recordId: record.id };
    }

    // Create a new chunk with generated id and timestamp
    const newChunk: BufferedObservationChunk = {
      id: `ombuf-${crypto.randomUUID()}`,
      cycleId: chunk.cycleId,
      observations: chunk.observations,
      tokenCount: chunk.tokenCount,
      messageIds: chunk.messageIds,
      messageTokens: chunk.messageTokens,
      lastObservedAt: chunk.lastObservedAt,
      createdAt: new Date(),
      suggestedContinuation: chunk.suggestedContinuation,
      currentTask: chunk.currentTask,
      threadTitle: chunk.threadTitle,
      extractedValues: chunk.extractedValues,
      extractionFailures: chunk.extractionFailures,
    };

    // Add chunk to the array
    record.bufferedObservationChunks = [...existingChunks, newChunk];

    if (input.lastBufferedAtTime) {
      record.lastBufferedAtTime = maxObservationCursor(record.lastBufferedAtTime, input.lastBufferedAtTime) ?? null;
    }

    record.updatedAt = new Date();
    return { persisted: true, recordId: record.id };
  }

  async swapBufferedToActive(input: SwapBufferedToActiveInput): Promise<SwapBufferedToActiveResult> {
    this.assertFence(undefined, 'swapBufferedToActive');
    const { id, activationRatio, lastObservedAt } = input;
    const record = this.findObservationalMemoryRecordById(id);
    if (!record) {
      throw new Error(`Observational memory record not found: ${id}`);
    }
    const emptyResult: SwapBufferedToActiveResult = {
      chunksActivated: 0,
      messageTokensActivated: 0,
      observationTokensActivated: 0,
      messagesActivated: 0,
      activatedCycleIds: [],
      activatedMessageIds: [],
    };
    if (record.supersededBy) {
      return { ...emptyResult, retired: true };
    }

    // Activation always works on the stored list, so a chunk appended after the caller read
    // the record is never dropped. Caller-provided refreshed chunks only override token weights.
    const persistedChunks = Array.isArray(record.bufferedObservationChunks) ? record.bufferedObservationChunks : [];
    const refreshedWeights = new Map(
      (Array.isArray(input.bufferedChunks) ? input.bufferedChunks : []).map(c => [c.id, c.messageTokens]),
    );
    const chunks = persistedChunks.map(c =>
      refreshedWeights.has(c.id) ? { ...c, messageTokens: refreshedWeights.get(c.id)! } : c,
    );
    if (chunks.length === 0) {
      return emptyResult;
    }

    // Calculate target: how many message tokens to remove so that
    // (1 - activationRatio) * threshold worth of raw messages remain.
    // e.g., ratio=0.8, threshold=5000, pending=6000 → remove 6000 - 1000 = 5000
    const retentionFloor = input.messageTokensThreshold * (1 - activationRatio);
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
    const activatedChunks = chunks.slice(0, chunksToActivate);
    const remainingChunks = persistedChunks.slice(chunksToActivate);

    // Combine activated chunks into content
    const activatedContent = activatedChunks.map(c => c.observations).join('\n\n');
    const activatedTokens = activatedChunks.reduce((sum, c) => sum + c.tokenCount, 0);
    const activatedMessageTokens = activatedChunks.reduce((sum, c) => sum + (c.messageTokens ?? 0), 0);
    const activatedMessageCount = activatedChunks.reduce((sum, c) => sum + c.messageIds.length, 0);
    const activatedCycleIds = activatedChunks.map(c => c.cycleId).filter((id): id is string => !!id);
    const activatedMessageIds = activatedChunks.flatMap(c => c.messageIds);

    // Derive lastObservedAt from the latest activated chunk, or use provided value
    const latestChunk = activatedChunks[activatedChunks.length - 1];
    const derivedLastObservedAt =
      lastObservedAt ?? (latestChunk?.lastObservedAt ? new Date(latestChunk.lastObservedAt) : new Date());

    // Append activated content to active observations with message boundary for cache stability
    if (record.activeObservations) {
      const boundary = `\n\n--- message boundary (${derivedLastObservedAt.toISOString()}) ---\n\n`;
      record.activeObservations = `${record.activeObservations}${boundary}${activatedContent}`;
    } else {
      record.activeObservations = activatedContent;
    }

    // Update observation token count
    record.observationTokenCount = (record.observationTokenCount ?? 0) + activatedTokens;

    // Decrement pending message tokens (clamped to zero)
    record.pendingMessageTokens = Math.max(0, (record.pendingMessageTokens ?? 0) - activatedMessageTokens);

    // NOTE: We intentionally do NOT add activatedMessageIds to record.observedMessageIds.
    // observedMessageIds is used by getUnobservedMessages to filter future messages.
    // Since AI SDK may reuse message IDs for new content, adding them here would
    // permanently block new content from being observed. Instead, we return
    // activatedMessageIds so the caller can remove them from messageList directly.

    // Update buffered state with remaining chunks
    record.bufferedObservationChunks = remainingChunks.length > 0 ? remainingChunks : undefined;

    // Update timestamps. The cursor never moves backward.
    record.lastObservedAt = maxObservationCursor(record.lastObservedAt, derivedLastObservedAt);
    record.updatedAt = new Date();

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
  }

  async createReflectionGeneration(input: CreateReflectionGenerationInput): Promise<ObservationalMemoryRecord> {
    this.assertFence(undefined, 'createReflectionGeneration');
    const { currentRecord } = input;
    const stored = this.findObservationalMemoryRecordById(currentRecord.id);
    if (!stored) return currentRecord;
    if (stored.supersededBy) {
      return this.resolveLiveObservationalMemoryRecord(stored.id) ?? currentRecord;
    }
    const plan = planReflectionGenerationText({
      storedObservations: stored.activeObservations,
      storedObservationTokenCount: stored.observationTokenCount,
      snapshotObservations: currentRecord.activeObservations,
      snapshotObservationTokenCount: currentRecord.observationTokenCount,
      reflection: input.reflection,
      tokenCount: input.tokenCount,
    });
    if (!plan) return stored;
    return this.rollOverObservationalMemory(
      stored,
      plan.observations,
      plan.tokenCount,
      input.newRecordId,
      input.currentRecord.metadata,
    );
  }

  /**
   * Create the next generation from the stored record and retire the stored record in one
   * synchronous step. Buffered chunks move to the new generation; buffering state, flags,
   * counters, and the cursor carry over; buffered reflection state does not.
   */
  private rollOverObservationalMemory(
    stored: ObservationalMemoryRecord,
    observations: string,
    tokenCount: number,
    newRecordId?: string,
    snapshotMetadata?: Record<string, unknown>,
  ): ObservationalMemoryRecord {
    const key = this.getObservationalMemoryKey(stored.threadId, stored.resourceId);
    const now = new Date();
    const chunks = Array.isArray(stored.bufferedObservationChunks) ? stored.bufferedObservationChunks : [];

    const newRecord: ObservationalMemoryRecord = {
      id: newRecordId ?? crypto.randomUUID(),
      scope: stored.scope,
      threadId: stored.threadId,
      resourceId: stored.resourceId,
      // Timestamps at top level
      createdAt: now,
      updatedAt: now,
      // Carried verbatim: inventing a cursor here would mark unobserved messages (and moved chunks) as observed.
      lastObservedAt: stored.lastObservedAt,
      originType: 'reflection',
      generationCount: stored.generationCount + 1,
      supersededBy: null,
      activeObservations: observations,
      bufferedObservationChunks: chunks.length > 0 ? [...chunks] : undefined,
      config: stored.config,
      totalTokensObserved: stored.totalTokensObserved,
      observationTokenCount: tokenCount,
      pendingMessageTokens: stored.pendingMessageTokens ?? 0,
      isReflecting: false,
      isObserving: false,
      isBufferingObservation: stored.isBufferingObservation ?? false,
      isBufferingReflection: false,
      lastBufferedAtTokens: stored.lastBufferedAtTokens ?? 0,
      lastBufferedAtTime: stored.lastBufferedAtTime ?? null,
      // Timezone used for observation date formatting
      observedTimezone: stored.observedTimezone,
      // Extensible metadata (optional). The caller's staged metadata (the durable observation
      // cursor) is newer than the stored copy and must survive the rollover.
      metadata: structuredClone({ ...(stored.metadata ?? {}), ...(snapshotMetadata ?? {}) }),
    };

    // Retire the stored record: chunks moved, liveness marker set (never cleared).
    stored.bufferedObservationChunks = undefined;
    stored.supersededBy = newRecord.id;
    stored.updatedAt = now;

    // Add as first record (most recent)
    const existing = this.db.observationalMemory.get(key) ?? [];
    this.db.observationalMemory.set(key, [newRecord, ...existing]);

    return newRecord;
  }

  async updateBufferedReflection(input: UpdateBufferedReflectionInput): Promise<void> {
    this.assertFence(undefined, 'updateBufferedReflection');
    const { id, reflection, tokenCount, inputTokenCount, reflectedObservationLineCount } = input;
    const record = this.findObservationalMemoryRecordById(id);
    if (!record) {
      throw new Error(`Observational memory record not found: ${id}`);
    }

    const existing = record.bufferedReflection || '';
    record.bufferedReflection = existing ? `${existing}\n\n${reflection}` : reflection;
    record.bufferedReflectionTokens = (record.bufferedReflectionTokens || 0) + tokenCount;
    record.bufferedReflectionInputTokens = (record.bufferedReflectionInputTokens || 0) + inputTokenCount;
    record.reflectedObservationLineCount = reflectedObservationLineCount;
    record.updatedAt = new Date();
  }

  async swapBufferedReflectionToActive(input: SwapBufferedReflectionToActiveInput): Promise<ObservationalMemoryRecord> {
    this.assertFence(undefined, 'swapBufferedReflectionToActive');
    const { currentRecord } = input;
    const record = this.findObservationalMemoryRecordById(currentRecord.id);
    if (!record) return currentRecord;
    if (record.supersededBy) {
      return this.resolveLiveObservationalMemoryRecord(record.id) ?? currentRecord;
    }

    if (!record.bufferedReflection) {
      throw new Error('No buffered reflection to swap');
    }
    // Only appends may have happened since the caller's snapshot; a rewrite invalidates
    // the reflected line count.
    if (!isAppendOnlySince(record.activeObservations, currentRecord.activeObservations)) {
      return record;
    }
    // The swap must consume the buffer and reflected line count the caller read; another
    // writer may have extended both since, which the activated text alone cannot reveal.
    if (!isBufferedReflectionUnchangedSince(record, currentRecord)) {
      return record;
    }

    const bufferedReflection = record.bufferedReflection;
    const reflectedLineCount = record.reflectedObservationLineCount ?? 0;

    // Split current activeObservations by the boundary line count.
    // Lines 0..reflectedLineCount were reflected on → replaced by bufferedReflection.
    // Lines after reflectedLineCount were added after reflection started → kept as-is.
    const currentObservations = record.activeObservations ?? '';
    const allLines = currentObservations.split('\n');
    const unreflectedLines = allLines.slice(reflectedLineCount);
    const unreflectedContent = unreflectedLines.join('\n').trim();

    // New activeObservations = bufferedReflection + unreflected observations
    const newObservations = unreflectedContent ? `${bufferedReflection}\n\n${unreflectedContent}` : bufferedReflection;

    // tokenCount is computed by the processor from its snapshot; add tokens appended since.
    const tokenCount =
      input.tokenCount + Math.max(0, (record.observationTokenCount ?? 0) - (currentRecord.observationTokenCount ?? 0));
    const newRecord = this.rollOverObservationalMemory(record, newObservations, tokenCount, input.newRecordId);
    // Mark the successor before clearing the retired record: a caller holding the live stored
    // record (as getObservationalMemory returns it) passes that same object as currentRecord.
    const result = withBufferedReflectionVerified(newRecord, currentRecord);

    // Clear buffered state on old record
    record.bufferedReflection = undefined;
    record.bufferedReflectionTokens = undefined;
    record.bufferedReflectionInputTokens = undefined;
    record.reflectedObservationLineCount = undefined;

    return result;
  }

  async setReflectingFlag(id: string, isReflecting: boolean): Promise<void> {
    const record = this.findObservationalMemoryRecordById(id);
    if (!record) {
      throw new Error(`Observational memory record not found: ${id}`);
    }

    record.isReflecting = isReflecting;
    record.updatedAt = new Date();
  }

  async setObservingFlag(id: string, isObserving: boolean): Promise<void> {
    const record = this.findObservationalMemoryRecordById(id);
    if (!record) {
      throw new Error(`Observational memory record not found: ${id}`);
    }

    record.isObserving = isObserving;
    record.updatedAt = new Date();
  }

  async setBufferingObservationFlag(id: string, isBuffering: boolean, lastBufferedAtTokens?: number): Promise<void> {
    const record = this.resolveLiveObservationalMemoryRecord(id);
    if (!record) {
      throw new Error(`Observational memory record not found: ${id}`);
    }

    record.isBufferingObservation = isBuffering;
    if (lastBufferedAtTokens !== undefined) {
      record.lastBufferedAtTokens = lastBufferedAtTokens;
    }
    record.updatedAt = new Date();
  }

  async setBufferingReflectionFlag(id: string, isBuffering: boolean): Promise<void> {
    const record = this.findObservationalMemoryRecordById(id);
    if (!record) {
      throw new Error(`Observational memory record not found: ${id}`);
    }

    record.isBufferingReflection = isBuffering;
    record.updatedAt = new Date();
  }

  async clearObservationalMemory(threadId: string | null, resourceId: string): Promise<void> {
    const key = this.getObservationalMemoryKey(threadId, resourceId);
    this.db.observationalMemory.delete(key);
  }

  async setPendingMessageTokens(id: string, tokenCount: number): Promise<void> {
    const record = this.resolveLiveObservationalMemoryRecord(id);
    if (!record) {
      throw new Error(`Observational memory record not found: ${id}`);
    }

    record.pendingMessageTokens = tokenCount;
    record.updatedAt = new Date();
  }

  async updateObservationalMemoryConfig(input: UpdateObservationalMemoryConfigInput): Promise<void> {
    const record = this.findObservationalMemoryRecordById(input.id);
    if (!record) {
      throw new Error(`Observational memory record not found: ${input.id}`);
    }

    record.config = this.deepMergeConfig(record.config as Record<string, unknown>, input.config);
    record.updatedAt = new Date();
  }

  /**
   * Helper to find an observational memory record by ID across all keys
   */
  private findObservationalMemoryRecordById(id: string): ObservationalMemoryRecord | null {
    for (const records of this.db.observationalMemory.values()) {
      const record = records.find(r => r.id === id);
      if (record) return record;
    }
    return null;
  }
}
