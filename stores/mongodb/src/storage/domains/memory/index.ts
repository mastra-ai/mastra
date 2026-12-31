import { createHash } from 'node:crypto';
import {
  assertActiveObservationsApplied,
  isAppendOnlySince,
  isBufferedChunkCoveredByCursor,
  isBufferedReflectionUnchangedSince,
  maxObservationCursor,
  planReflectionGenerationText,
  withBufferedReflectionVerified,
} from '@internal/core/memory';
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
  MemoryStorage,
  normalizePerPage,
  calculatePagination,
  pendingQueueThreadId,
  queuedQueueThreadId,
  resolveRunFence,
  RunFenceConflictError,
  safelyParseJSON,
  takenQueueThreadId,
  storageMessageMatchesMetadataFilter,
  validateStorageMetadataFilter,
  TABLE_MEMORY_RUN_FENCES,
  TABLE_MESSAGES,
  TABLE_RESOURCES,
  TABLE_THREADS,
} from '@mastra/core/storage';

/**
 * Local constant for the observational memory table name.
 * Defined locally to avoid a static import that crashes on older @mastra/core
 * versions that don't export TABLE_OBSERVATIONAL_MEMORY.
 */
const OM_TABLE = 'mastra_observational_memory' as const;
const MAX_METADATA_CAS_ATTEMPTS = 100;
import type {
  PendingSignalEnqueueResult,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
  StorageResourceType,
  StorageListMessagesInput,
  StorageListMessagesByResourceIdInput,
  StorageListMessagesOutput,
  StorageListThreadsInput,
  StorageListThreadsOutput,
  StorageCloneThreadInput,
  StorageCloneThreadOutput,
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
  RunFence,
  TryAdmitSignalRunArgs,
  TryAdmitSignalRunResult,
} from '@mastra/core/storage';
import { BSON } from 'mongodb';
import type { ClientSession, Collection } from 'mongodb';
import type { MongoDBConnector } from '../../connectors/MongoDBConnector';
import { resolveMongoDBConfig } from '../../db';
import { resolveTargets, runPrune } from '../../retention';
import type { MongoDBDomainConfig, MongoDBIndexConfig } from '../../types';
import { getRunClaims, isDuplicateKeyError, withRunFence } from '../run-fencing';
import type { RunFenceCheck } from '../run-fencing';
import { formatDateForMongoDB } from '../utils';

type OMCollection = Collection<any>;

/** Canonical head order: newest generation, then earliest createdAt, then lowest id. */
const OM_HEAD_SORT = { generationCount: -1, createdAt: 1, id: 1 } as const;
/** Max redirects when a write aimed at a retired record follows the head. */
const OM_MAX_HEAD_HOPS = 3;
/** Max read-decide-conditional-update rounds before giving up on a contended record. */
const OM_MAX_CONDITIONAL_ATTEMPTS = 3;

/** Document `_id` of a key's generation-0 record; see `initializeObservationalMemory`. */
function getGeneration0DocumentId(lookupKey: string): string {
  return `om0_${createHash('sha256').update(lookupKey).digest('hex').slice(0, 32)}`;
}

/**
 * Inputs for a rollover's successor, stored on the fenced (retired) document so that any
 * process can finish the rollover. Small by design: no chunks or text copies beyond the
 * reflection itself; everything else is copied from the frozen old document.
 */
interface PendingSuccessor {
  newId: string;
  /** `equal`: the successor's text is `reflection`. `append`: `reflection` + the old text after `snapTextLength`. */
  mode: 'equal' | 'append';
  reflection: string;
  tokenCount: number;
  snapTextLength: number;
  snapObservationTokenCount: number;
  /** Clear the old document's buffered reflection fields during cleanup (buffered reflection swap). */
  clearBufferedReflection: boolean;
  createdAt: Date;
  /** The caller's staged metadata (the durable observation cursor), overlaid on the stored copy. */
  snapshotMetadata?: Record<string, unknown> | null;
}

/**
 * The successor document of a fenced (frozen) document: a pure function of the old document's
 * final state and the rollover inputs, so concurrent roll-forwards insert identical documents.
 * Buffered chunks, the cursor, buffering markers, flags, and counters carry over; buffered
 * reflection state does not.
 */
function buildSuccessorDocument(old: any, pending: PendingSuccessor): Record<string, unknown> {
  let activeObservations = pending.reflection;
  let observationTokenCount = pending.tokenCount;
  if (pending.mode === 'append') {
    const tail = String(old.activeObservations ?? '')
      .slice(pending.snapTextLength)
      .trimStart();
    activeObservations = pending.reflection ? `${pending.reflection}\n\n${tail}` : tail;
    observationTokenCount =
      pending.tokenCount + Math.max(0, Number(old.observationTokenCount || 0) - pending.snapObservationTokenCount);
  }
  return {
    id: pending.newId,
    lookupKey: old.lookupKey,
    scope: old.scope,
    resourceId: old.resourceId,
    threadId: old.threadId ?? null,
    activeObservations,
    activeObservationsPendingUpdate: null,
    originType: 'reflection',
    config: old.config ?? null,
    generationCount: Number(old.generationCount || 0) + 1,
    lastObservedAt: old.lastObservedAt ?? null,
    lastReflectionAt: pending.createdAt,
    pendingMessageTokens: old.pendingMessageTokens ?? 0,
    totalTokensObserved: old.totalTokensObserved ?? 0,
    observationTokenCount,
    bufferedObservationChunks: Array.isArray(old.bufferedObservationChunks) ? old.bufferedObservationChunks : [],
    isObserving: false,
    isReflecting: false,
    isBufferingObservation: Boolean(old.isBufferingObservation),
    isBufferingReflection: false,
    lastBufferedAtTokens: old.lastBufferedAtTokens ?? 0,
    lastBufferedAtTime: old.lastBufferedAtTime ?? null,
    observedTimezone: old.observedTimezone ?? null,
    metadata: pending.snapshotMetadata
      ? { ...(old.metadata ?? {}), ...pending.snapshotMetadata }
      : (old.metadata ?? null),
    supersededBy: null,
    createdAt: pending.createdAt,
    updatedAt: pending.createdAt,
  };
}

/** Equality filters for `fields` as stored in `doc` (`$exists: false` for absent fields). */
function matchStoredFields(doc: any, fields: string[]): Record<string, unknown> {
  return Object.fromEntries(fields.map(f => [f, doc[f] === undefined ? { $exists: false } : doc[f]]));
}

function omNotFound(operation: string, id: string): MastraError {
  return new MastraError({
    id: createStorageErrorId('MONGODB', operation, 'NOT_FOUND'),
    text: `Observational memory record not found: ${id}`,
    domain: ErrorDomain.STORAGE,
    category: ErrorCategory.THIRD_PARTY,
    details: { id },
  });
}

function omConflict(operation: string, id: string): MastraError {
  return new MastraError({
    id: createStorageErrorId('MONGODB', operation, 'CONFLICT'),
    text: `Observational memory record ${id} kept changing during ${operation}; giving up after ${OM_MAX_CONDITIONAL_ATTEMPTS} attempts`,
    domain: ErrorDomain.STORAGE,
    category: ErrorCategory.THIRD_PARTY,
    details: { id },
  });
}

function omNoLiveHead(id: string): MastraError {
  return new MastraError({
    id: createStorageErrorId('MONGODB', 'RESOLVE_OBSERVATIONAL_MEMORY_HEAD', 'FAILED'),
    text: `Observational memory record ${id} is superseded but no live head was found`,
    domain: ErrorDomain.STORAGE,
    category: ErrorCategory.THIRD_PARTY,
    details: { id },
  });
}

/** Undoes the writes of an admission that ends with `answer`. */
class SignalRunAdmissionRollback extends Error {
  constructor(readonly answer: TryAdmitSignalRunResult) {
    super('Signal run admission rolled back');
  }
}

/** A thread document as callers see it, without the fields only this store uses. */
function toThread(doc: any): StorageThreadType {
  return {
    id: doc.id,
    resourceId: doc.resourceId,
    title: doc.title,
    metadata: typeof doc.metadata === 'string' ? safelyParseJSON(doc.metadata) : doc.metadata,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function toResource(doc: any): StorageResourceType {
  return {
    id: doc.id,
    workingMemory: doc.workingMemory || '',
    metadata: typeof doc.metadata === 'string' ? safelyParseJSON(doc.metadata) : doc.metadata,
    createdAt: formatDateForMongoDB(doc.createdAt),
    updatedAt: formatDateForMongoDB(doc.updatedAt),
  };
}

export class MemoryStorageMongoDB extends MemoryStorage {
  override readonly supportsPartialThreadUpdate = true;
  override readonly supportsAtomicWorkingMemoryMerge = true;
  readonly supportsObservationalMemory = true;
  readonly supportsObservationalMemoryHistorySearch = true;
  /** Whether the deployment has transactions. Defined in the constructor: the base class declares a field. */
  declare readonly supportsPendingSignals: boolean;

  #connector: MongoDBConnector;
  #skipDefaultIndexes?: boolean;
  #indexes?: MongoDBIndexConfig[];

  /** Collections managed by this domain */
  static readonly MANAGED_COLLECTIONS = [
    TABLE_THREADS,
    TABLE_MESSAGES,
    TABLE_RESOURCES,
    OM_TABLE,
    TABLE_MEMORY_RUN_FENCES,
  ] as const;

  /**
   * Retention-eligible collections. The observational-memory collection is
   * excluded: it has no timestamp anchor to age on. All anchors are BSON dates.
   * A run fence's `retiredAt` stays null until the execution holding it
   * settles, and null is never pruned.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    messages: { table: TABLE_MESSAGES, column: 'createdAt', indexed: true },
    resources: { table: TABLE_RESOURCES, column: 'createdAt', indexed: true },
    threads: { table: TABLE_THREADS, column: 'createdAt', indexed: true },
    runFences: { table: TABLE_MEMORY_RUN_FENCES, column: 'retiredAt', indexed: true },
  };

  constructor(config: MongoDBDomainConfig) {
    super();
    this.#connector = resolveMongoDBConfig(config);
    Object.defineProperty(this, 'supportsPendingSignals', { get: () => this.#connector.hasTransactions });
    this.#skipDefaultIndexes = config.skipDefaultIndexes;
    // Filter indexes to only those for collections managed by this domain
    this.#indexes = config.indexes?.filter(idx =>
      (MemoryStorageMongoDB.MANAGED_COLLECTIONS as readonly string[]).includes(idx.collection),
    );
  }

  private async getCollection(name: string) {
    return this.#connector.getCollection(name);
  }

  async init(): Promise<void> {
    await this.#connector.createTransactionCollections(MemoryStorageMongoDB.MANAGED_COLLECTIONS);
    await this.createDefaultIndexes();
    await this.createCustomIndexes();
    await this.#warnIfOMIdIndexMissing();
    await this.#maintainSupersededBy();
  }

  /**
   * Fenced writes need multi-document transactions, so only replica sets and
   * sharded clusters fence. Rejects while the deployment can't be probed.
   */
  override supportsRunFencing(): Promise<boolean> {
    return this.#connector.probeTransactions();
  }

  override async raiseRunFence(fence: RunFence): Promise<boolean> {
    try {
      const fences = await getRunClaims(this.#connector, TABLE_MEMORY_RUN_FENCES);
      // The upsert raises an older fence, reaffirms our own, or creates a
      // missing one. Any other fence makes its insert fail on the duplicate
      // _id; one raced in older than ours is raised on the next pass. Every
      // write un-retires the fence.
      for (;;) {
        try {
          await fences.updateOne(
            {
              _id: fence.runId,
              $or: [
                { generation: { $lt: fence.generation } },
                { generation: fence.generation, ownerId: fence.ownerId },
              ],
            },
            { $set: { generation: fence.generation, ownerId: fence.ownerId, retiredAt: null } },
            { upsert: true },
          );
          return true;
        } catch (error) {
          if (!isDuplicateKeyError(error)) throw error;
        }
        const current = await fences.findOne({ _id: fence.runId }, { readPreference: 'primary' });
        if (current && current.generation >= fence.generation) {
          return current.generation === fence.generation && current.ownerId === fence.ownerId;
        }
      }
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'RAISE_RUN_FENCE', 'FAILED'),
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
      const fences = await getRunClaims(this.#connector, TABLE_MEMORY_RUN_FENCES);
      const retired = await fences.updateOne(
        { _id: fence.runId, generation: fence.generation, ownerId: fence.ownerId },
        [{ $set: { retiredAt: '$$NOW' } }],
      );
      return retired.matchedCount > 0;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'RETIRE_RUN_FENCE', 'FAILED'),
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
    return resolved && { claims: TABLE_MEMORY_RUN_FENCES, fence: resolved, operation };
  }

  /**
   * Delete memory rows older than each table's `maxAge`, batched. Order is
   * messages → resources → threads so child rows never outlive the delete of
   * their thread; run fences are independent and go last. Like
   * `deleteThread()`, this does not sweep vector-store embeddings —
   * semantic-recall vectors live in a separate vector store the memory domain
   * cannot reach; cleaning those up is the operator's concern.
   */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const targets = resolveTargets({
      policies,
      descriptor: MemoryStorageMongoDB.retentionTables,
      order: ['messages', 'resources', 'threads', 'runFences'],
    });
    return runPrune({ connector: this.#connector, domain: 'memory', targets, options, logger: this.logger });
  }

  /**
   * Returns default index definitions for the memory domain collections.
   */
  getDefaultIndexDefinitions(): MongoDBIndexConfig[] {
    return [
      // Threads: point lookups (id) + resource-scoped listing sorted by createdAt or updatedAt.
      // A single descending compound serves both ASC and DESC sorts, and its resourceId prefix
      // covers resourceId-only filters. Unfiltered (no resourceId) listing is a rare admin path
      // left to an in-memory sort rather than carrying standalone single-field sort indexes.
      { collection: TABLE_THREADS, keys: { id: 1 }, options: { unique: true } },
      { collection: TABLE_THREADS, keys: { resourceId: 1, createdAt: -1, id: -1 } },
      { collection: TABLE_THREADS, keys: { resourceId: 1, updatedAt: -1, id: -1 } },
      // Messages: point lookups (id) + per-thread retrieval (listMessages) and per-resource
      // retrieval (listMessagesByResourceId), both sorted by createdAt. The compound prefixes
      // cover thread_id-only and resourceId-only filters.
      { collection: TABLE_MESSAGES, keys: { id: 1 }, options: { unique: true } },
      { collection: TABLE_MESSAGES, keys: { thread_id: 1, createdAt: 1 } },
      { collection: TABLE_MESSAGES, keys: { resourceId: 1, createdAt: 1 } },
      // Resources: only ever fetched by id.
      { collection: TABLE_RESOURCES, keys: { id: 1 }, options: { unique: true } },
      // Observational Memory: point lookups (id) + latest-generation-per-lookupKey. The compound
      // prefix covers lookupKey-only filters.
      { collection: OM_TABLE, keys: { id: 1 }, options: { unique: true } },
      { collection: OM_TABLE, keys: { lookupKey: 1, generationCount: -1 } },
    ];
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
        const collection = await this.getCollection(indexDef.collection);
        await collection.createIndex(indexDef.keys, indexDef.options);
      } catch (error) {
        // Fail loud: a silently missing index degrades query performance at scale.
        // Users who manage their own indexes can set skipDefaultIndexes.
        const mongoCode = (error as any)?.code;
        const isUniqueConflict = mongoCode === 85 && indexDef.options?.unique === true;
        const field = Object.keys(indexDef.keys)[0] ?? 'id';
        const indexName = Object.entries(indexDef.keys)
          .map(([k, v]) => `${k}_${v}`)
          .join('_');
        const text = isUniqueConflict
          ? `Index conflict on collection "${indexDef.collection}": an existing non-unique index on { ${field}: 1 } conflicts with Mastra's required unique index.\n\n` +
            `To migrate:\n` +
            `  1. Check for duplicates:  db.${indexDef.collection}.aggregate([{ $group: { _id: "$${field}", n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }])\n` +
            `  2. Drop the old index:    db.${indexDef.collection}.dropIndex("${indexName}")\n` +
            `  3. Recreate as unique:    db.${indexDef.collection}.createIndex({ ${field}: 1 }, { unique: true })\n\n` +
            `Alternatively, set skipDefaultIndexes: true to manage indexes yourself.`
          : `Failed to create default index on collection "${indexDef.collection}". Set skipDefaultIndexes to manage indexes yourself.`;
        throw new MastraError(
          {
            id: createStorageErrorId('MONGODB', 'CREATE_DEFAULT_INDEXES', 'FAILED'),
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.THIRD_PARTY,
            text,
            details: { collection: indexDef.collection },
          },
          error,
        );
      }
    }
  }

  /**
   * Creates custom user-defined indexes for this domain's collections.
   */
  async createCustomIndexes(): Promise<void> {
    if (!this.#indexes || this.#indexes.length === 0) {
      return;
    }

    for (const indexDef of this.#indexes) {
      try {
        const collection = await this.getCollection(indexDef.collection);
        await collection.createIndex(indexDef.keys, indexDef.options);
      } catch (error) {
        // Log but continue - indexes are performance optimizations
        this.logger?.warn?.(`Failed to create custom index on ${indexDef.collection}:`, error);
      }
    }
  }

  async dangerouslyClearAll(): Promise<void> {
    const [threadsCollection, messagesCollection, resourcesCollection, omCollection, fencesCollection] =
      await Promise.all([
        this.getCollection(TABLE_THREADS),
        this.getCollection(TABLE_MESSAGES),
        this.getCollection(TABLE_RESOURCES),
        this.getCollection(OM_TABLE),
        this.getCollection(TABLE_MEMORY_RUN_FENCES),
      ]);

    await Promise.all([
      threadsCollection.deleteMany({}),
      messagesCollection.deleteMany({}),
      resourcesCollection.deleteMany({}),
      omCollection.deleteMany({}),
      fencesCollection.deleteMany({}),
    ]);
  }

  private parseRow(row: any): MastraDBMessage {
    let content = row.content;
    if (typeof content === 'string') {
      try {
        content = JSON.parse(content);
      } catch {
        // use content as is if it's not JSON
      }
    }

    const result = {
      id: row.id,
      content,
      role: row.role,
      createdAt: formatDateForMongoDB(row.createdAt),
      threadId: row.thread_id,
      resourceId: row.resourceId,
    } as MastraDBMessage;

    if (row.type && row.type !== 'v2') result.type = row.type;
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

    const collection = await this.getCollection(TABLE_MESSAGES);
    const resourceFilter = resourceId ? { resourceId } : {};

    // Phase 1: Batch-fetch metadata for all target messages in a single query.
    // This replaces per-include findOne + full thread load with one batched lookup.
    const targetIds = include.map(inc => inc.id).filter(Boolean);
    if (targetIds.length === 0) return null;

    const targetDocs = await collection
      .find({ id: { $in: targetIds }, ...resourceFilter }, { projection: { id: 1, thread_id: 1, createdAt: 1 } })
      .toArray();

    if (targetDocs.length === 0) return null;

    const targetMap = new Map(
      targetDocs.map((doc: any) => [doc.id, { threadId: doc.thread_id, createdAt: doc.createdAt }]),
    );

    // Phase 2: Use cursor-based range queries with limits instead of loading entire threads.
    // For each include, fetch only the needed context window using createdAt range + limit.
    const includedMessages: any[] = [];

    for (const inc of include) {
      const { id, withPreviousMessages = 0, withNextMessages = 0 } = inc;
      const target = targetMap.get(id);
      if (!target) continue;

      // Fetch the target message + previous messages, ordered DESC and limited.
      // Messages are ordered by (createdAt, id), so the range has to compare on both. Comparing
      // on createdAt alone resolves a pinned message to whichever id sorts highest among rows
      // sharing its timestamp, which a batched save produces routinely.
      const prevMessages = await collection
        .find({
          thread_id: target.threadId,
          ...resourceFilter,
          $or: [{ createdAt: { $lt: target.createdAt } }, { createdAt: target.createdAt, id: { $lte: id } }],
        })
        .sort({ createdAt: -1, id: -1 })
        .limit(withPreviousMessages + 1)
        .toArray();
      includedMessages.push(...prevMessages);

      // Fetch messages after the target (only if requested)
      if (withNextMessages > 0) {
        const nextMessages = await collection
          .find({
            thread_id: target.threadId,
            ...resourceFilter,
            $or: [{ createdAt: { $gt: target.createdAt } }, { createdAt: target.createdAt, id: { $gt: id } }],
          })
          .sort({ createdAt: 1, id: 1 })
          .limit(withNextMessages)
          .toArray();
        includedMessages.push(...nextMessages);
      }
    }

    // Remove duplicates
    const seen = new Set<string>();
    const dedupedMessages = includedMessages.filter(msg => {
      if (seen.has(msg.id)) return false;
      seen.add(msg.id);
      return true;
    });

    return dedupedMessages.map(row => this.parseRow(row));
  }

  public async listMessagesById({ messageIds }: { messageIds: string[] }): Promise<{ messages: MastraDBMessage[] }> {
    if (messageIds.length === 0) return { messages: [] };
    try {
      const collection = await this.getCollection(TABLE_MESSAGES);
      const rawMessages = await collection
        .find({ id: { $in: messageIds } })
        .sort({ createdAt: -1 })
        .toArray();

      const list = new MessageList().add(
        rawMessages.map(this.parseRow) as (MastraMessageV1 | MastraDBMessage)[],
        'memory',
      );
      return { messages: list.get.all.db() };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'LIST_MESSAGES_BY_ID', 'FAILED'),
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

    // Normalize threadId to array
    const threadIds = Array.isArray(threadId) ? threadId : [threadId];
    for (const id of threadIds) assertNotQueueThreadId(id, 'listMessages');

    if (threadIds.length === 0 || threadIds.some(id => !id.trim())) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'LIST_MESSAGES', 'INVALID_THREAD_ID'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: Array.isArray(threadId) ? threadId.join(',') : threadId },
        },
        new Error('threadId must be a non-empty string or array of non-empty strings'),
      );
    }

    if (page < 0) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'LIST_MESSAGES', 'INVALID_PAGE'),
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
      // Determine sort field and direction
      const { field, direction } = this.parseOrderBy(orderBy, 'ASC');
      const sortOrder = direction === 'ASC' ? 1 : -1;

      const collection = await this.getCollection(TABLE_MESSAGES);

      // Build query conditions - use $in for multiple thread IDs
      const query: any = { thread_id: threadIds.length === 1 ? threadIds[0] : { $in: threadIds } };

      if (resourceId) {
        query.resourceId = resourceId;
      }

      if (filter?.dateRange?.start) {
        const startOp = filter.dateRange.startExclusive ? '$gt' : '$gte';
        query.createdAt = { ...query.createdAt, [startOp]: formatDateForMongoDB(filter.dateRange.start) };
      }

      if (filter?.dateRange?.end) {
        const endOp = filter.dateRange.endExclusive ? '$lt' : '$lte';
        query.createdAt = { ...query.createdAt, [endOp]: formatDateForMongoDB(filter.dateRange.end) };
      }

      // When perPage is 0 with no includes, there's nothing to return.
      if (perPage === 0 && (!include || include.length === 0)) {
        return { messages: [], total: 0, page, perPage: perPageForResponse, hasMore: false };
      }

      // When perPage is 0, we only need included messages — skip COUNT and data queries
      if (perPage === 0 && include && include.length > 0) {
        const includeMessages = await this._getIncludedMessages({ include, resourceId });
        const list = new MessageList().add(includeMessages ?? [], 'memory');
        return {
          messages: this._sortMessages(list.get.all.db(), field, direction),
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      const messages: any[] = [];
      let total = 0;

      // Step 1: Get paginated messages from the thread first (without excluding included ones)
      if (perPage !== 0) {
        const sortObj: any = { [field]: sortOrder };
        if (metadataFilter) {
          const candidates = (await collection.find(query).sort(sortObj).toArray())
            .map((row: any) => this.parseRow(row))
            .filter(message => storageMessageMatchesMetadataFilter(message.content, metadataFilter));
          total = candidates.length;
          messages.push(...(perPageInput === false ? candidates : candidates.slice(offset, offset + perPage)));
        } else {
          total = await collection.countDocuments(query);
          let cursor = collection.find(query).sort(sortObj).skip(offset);

          // Only apply limit if not unlimited
          // MongoDB's .limit(0) means "no limit" (returns all), not "return 0 documents"
          if (perPageInput !== false) {
            cursor = cursor.limit(perPage);
          }

          const dataResult = await cursor.toArray();
          messages.push(...dataResult.map((row: any) => this.parseRow(row)));
        }
      } else if (metadataFilter) {
        total = (await collection.find(query).toArray())
          .map((row: any) => this.parseRow(row))
          .filter(message => storageMessageMatchesMetadataFilter(message.content, metadataFilter)).length;
      } else {
        total = await collection.countDocuments(query);
      }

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

      const threadIdSet = new Set(threadIds);
      const returnedThreadMessageIds = new Set(
        finalMessages.filter(m => m.threadId && threadIdSet.has(m.threadId)).map(m => m.id),
      );
      const allThreadMessagesReturned = returnedThreadMessageIds.size >= total;
      const hasMore = metadataFilter
        ? perPageInput !== false && offset + perPage < total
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
          id: createStorageErrorId('MONGODB', 'LIST_MESSAGES', 'FAILED'),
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
    const metadataFilter = validateStorageMetadataFilter(filter?.metadata);

    if (!resourceId || typeof resourceId !== 'string' || resourceId.trim().length === 0) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'LIST_MESSAGES', 'INVALID_QUERY'),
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
          id: createStorageErrorId('MONGODB', 'LIST_MESSAGES', 'INVALID_PAGE'),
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
      // Determine sort field and direction
      const { field, direction } = this.parseOrderBy(orderBy, 'ASC');
      const sortOrder = direction === 'ASC' ? 1 : -1;

      const collection = await this.getCollection(TABLE_MESSAGES);

      // Build query conditions
      const query: any = {};

      // Add resourceId filter (required for listMessagesByResourceId)
      query.resourceId = resourceId;

      if (filter?.dateRange?.start) {
        const startOp = filter.dateRange.startExclusive ? '$gt' : '$gte';
        query.createdAt = { ...query.createdAt, [startOp]: formatDateForMongoDB(filter.dateRange.start) };
      }

      if (filter?.dateRange?.end) {
        const endOp = filter.dateRange.endExclusive ? '$lt' : '$lte';
        query.createdAt = { ...query.createdAt, [endOp]: formatDateForMongoDB(filter.dateRange.end) };
      }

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

      const messages: any[] = [];
      let total = 0;

      // Step 1: Get paginated messages
      if (perPage !== 0) {
        const sortObj: any = { [field]: sortOrder };
        if (metadataFilter) {
          const candidates = (await collection.find(query).sort(sortObj).toArray())
            .map((row: any) => this.parseRow(row))
            .filter(message => storageMessageMatchesMetadataFilter(message.content, metadataFilter));
          total = candidates.length;
          messages.push(...(perPageInput === false ? candidates : candidates.slice(offset, offset + perPage)));
        } else {
          total = await collection.countDocuments(query);
          let cursor = collection.find(query).sort(sortObj).skip(offset);

          // Only apply limit if not unlimited
          // MongoDB's .limit(0) means "no limit" (returns all), not "return 0 documents"
          if (perPageInput !== false) {
            cursor = cursor.limit(perPage);
          }

          const dataResult = await cursor.toArray();
          messages.push(...dataResult.map((row: any) => this.parseRow(row)));
        }
      } else if (metadataFilter) {
        total = (await collection.find(query).toArray())
          .map((row: any) => this.parseRow(row))
          .filter(message => storageMessageMatchesMetadataFilter(message.content, metadataFilter)).length;
      } else {
        total = await collection.countDocuments(query);
      }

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
          id: createStorageErrorId('MONGODB', 'LIST_MESSAGES_BY_RESOURCE_ID', 'FAILED'),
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
    if (messages.length === 0) return { messages: [] };
    for (const message of messages) assertNotQueueThreadId(message.threadId, 'saveMessages');

    try {
      const threadId = messages[0]?.threadId;
      if (!threadId) {
        throw new Error('Thread ID is required');
      }

      const collection = await this.getCollection(TABLE_MESSAGES);
      const threadsCollection = await this.getCollection(TABLE_THREADS);

      // Prepare messages for insertion
      const messagesToInsert = messages.map(message => {
        const time = message.createdAt || new Date();
        if (!message.threadId) {
          throw new Error(
            "Expected to find a threadId for message, but couldn't find one. An unexpected error has occurred.",
          );
        }
        if (!message.resourceId) {
          throw new Error(
            "Expected to find a resourceId for message, but couldn't find one. An unexpected error has occurred.",
          );
        }

        const row = {
          thread_id: message.threadId,
          content: typeof message.content === 'object' ? JSON.stringify(message.content) : message.content,
          role: message.role,
          type: message.type || 'v2',
          resourceId: message.resourceId,
        };
        const createdAt = formatDateForMongoDB(time);
        const queueIds = [pendingQueueThreadId, takenQueueThreadId, queuedQueueThreadId].map(id =>
          id(message.threadId!),
        );
        // A stored message keeps its createdAt. A signal of this thread becomes a message now, so it
        // takes the saved one.
        const keepsCreatedAt = { $not: { $in: ['$thread_id', { $literal: queueIds }] } };
        return {
          updateOne: {
            filter: { id: message.id },
            update: [
              {
                $replaceWith: {
                  $mergeObjects: [
                    '$$ROOT',
                    { $literal: row },
                    { createdAt: { $cond: [keepsCreatedAt, { $ifNull: ['$createdAt', createdAt] }, createdAt] } },
                  ],
                },
              },
            ],
            upsert: true,
          },
        };
      });

      // Collect every distinct thread touched by this batch (mirrors pg behaviour)
      const allThreadIds = new Set(messages.map(m => m.threadId!));
      const now = new Date();

      // Write messages and refresh each touched thread's updatedAt atomically when
      // supported. Operations are sequential because a transaction session is not
      // concurrency-safe; on a standalone server this degrades to the same sequential
      // best-effort behavior.
      const writeMessages = async (session?: ClientSession) => {
        await collection.bulkWrite(messagesToInsert, { session });
        for (const tid of allThreadIds) {
          await threadsCollection.updateOne({ id: tid }, { $set: { updatedAt: now } }, { session });
        }
      };
      const check = this.#runFenceCheck(fence, 'saveMessages');
      if (check) await withRunFence(this.#connector, check, writeMessages);
      else await this.#connector.withTransaction(writeMessages);

      const list = new MessageList().add(messages as (MastraMessageV1 | MastraDBMessage)[], 'memory');
      return { messages: list.get.all.db() };
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'SAVE_MESSAGES', 'FAILED'),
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

    const messageIds = messages.map(m => m.id);
    const collection = await this.getCollection(TABLE_MESSAGES);

    // Fenced, the read of the messages being merged runs inside the fence's transaction.
    return withRunFence(this.#connector, this.#runFenceCheck(fence, 'updateMessages'), async session => {
      // A signal that waits for a run is not a message yet.
      const readMessages = async () =>
        (await collection.find({ id: { $in: messageIds } }, { session }).toArray())
          .filter(row => !isQueueThreadId(row.thread_id))
          .map(row => this.parseRow(row));
      const existingMessagesParsed = await readMessages();

      if (existingMessagesParsed.length === 0) {
        return [];
      }

      const threadIdsToUpdate = new Set<string>();
      const bulkOps = [];

      for (const existingMessage of existingMessagesParsed) {
        const updatePayload = messages.find(m => m.id === existingMessage.id);
        if (!updatePayload) continue;

        const { id, ...fieldsToUpdate } = updatePayload;
        if (Object.keys(fieldsToUpdate).length === 0) continue;

        threadIdsToUpdate.add(existingMessage.threadId!);
        if (updatePayload.threadId && updatePayload.threadId !== existingMessage.threadId) {
          threadIdsToUpdate.add(updatePayload.threadId);
        }

        const updateDoc: any = {};
        const updatableFields = { ...fieldsToUpdate };

        // Special handling for content field to merge instead of overwrite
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
          updateDoc.content = JSON.stringify(newContent);
          delete updatableFields.content;
        }

        // Handle other fields
        for (const key in updatableFields) {
          if (Object.prototype.hasOwnProperty.call(updatableFields, key)) {
            const dbKey = key === 'threadId' ? 'thread_id' : key;
            let value = updatableFields[key as keyof typeof updatableFields];

            if (typeof value === 'object' && value !== null) {
              value = JSON.stringify(value);
            }
            updateDoc[dbKey] = value;
          }
        }

        if (Object.keys(updateDoc).length > 0) {
          bulkOps.push({
            updateOne: {
              filter: { id },
              update: { $set: updateDoc },
            },
          });
        }
      }

      if (bulkOps.length > 0) {
        await collection.bulkWrite(bulkOps, { session });
      }

      // Update thread timestamps
      if (threadIdsToUpdate.size > 0) {
        const threadsCollection = await this.getCollection(TABLE_THREADS);
        await threadsCollection.updateMany(
          { id: { $in: Array.from(threadIdsToUpdate) } },
          { $set: { updatedAt: new Date() } },
          { session },
        );
      }

      // Re-fetch updated messages
      return readMessages();
    });
  }

  async getResourceById({ resourceId }: { resourceId: string }): Promise<StorageResourceType | null> {
    try {
      const collection = await this.getCollection(TABLE_RESOURCES);
      const result = await collection.findOne<any>({ id: resourceId });

      if (!result) {
        return null;
      }

      return toResource(result);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'GET_RESOURCE_BY_ID', 'FAILED'),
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
      const collection = await this.getCollection(TABLE_RESOURCES);
      await collection.updateOne(
        { id: resource.id },
        {
          $set: { ...resource },
        },
        { upsert: true },
      );

      return resource;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'SAVE_RESOURCE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { resourceId: resource.id },
        },
        error,
      );
    }
  }

  /** Compare-and-swap, as in {@link updateThreadMetadata}, so `merge` can run more than once. */
  override async mergeResourceWorkingMemory({
    resourceId,
    merge,
  }: {
    resourceId: string;
    merge: (existing: string | undefined) => string;
  }): Promise<StorageResourceType> {
    const check = this.#runFenceCheck(undefined, 'mergeResourceWorkingMemory');
    const callbackError: { error?: unknown } = {};
    try {
      const collection = await this.getCollection(TABLE_RESOURCES);
      for (let attempt = 0; attempt < MAX_METADATA_CAS_ATTEMPTS; attempt++) {
        const mergeOnce = async (session?: ClientSession): Promise<StorageResourceType | undefined> => {
          const row = await collection.findOne<any>({ id: resourceId }, { readPreference: 'primary', session });
          let workingMemory: string;
          try {
            workingMemory = merge(row?.workingMemory || undefined);
          } catch (error) {
            callbackError.error = error;
            throw error;
          }
          const updatedAt = new Date();
          if (!row) {
            const created = { id: resourceId, workingMemory, metadata: {}, createdAt: updatedAt, updatedAt };
            await collection.insertOne({ ...created }, { session });
            return created;
          }
          const { matchedCount } = await collection.updateOne(
            { _id: row._id, workingMemory: row.workingMemory ?? null },
            { $set: { workingMemory, updatedAt } },
            { session },
          );
          return matchedCount ? { ...toResource(row), workingMemory, updatedAt } : undefined;
        };
        const merged = await withRunFence(this.#connector, check, mergeOnce).catch(error => {
          // Another first merge created the resource.
          if (isDuplicateKeyError(error)) return undefined;
          throw error;
        });
        if (merged) return merged;
        await new Promise(resolve => setTimeout(resolve, Math.random() * Math.min(2 ** attempt, 50)));
      }
      throw new Error(`Working memory of ${resourceId} kept changing after ${MAX_METADATA_CAS_ATTEMPTS} attempts`);
    } catch (error) {
      if (('error' in callbackError && error === callbackError.error) || isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'MERGE_RESOURCE_WORKING_MEMORY', 'FAILED'),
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
      const check = this.#runFenceCheck(fence, 'updateResource');
      const existingResource = await this.getResourceById({ resourceId });
      const collection = await this.getCollection(TABLE_RESOURCES);

      if (!existingResource) {
        // Another process can create the resource after the read, so only the given fields replace stored ones.
        const now = new Date();
        const row = await withRunFence(this.#connector, check, session =>
          collection.findOneAndUpdate(
            { id: resourceId },
            {
              $set: {
                updatedAt: now,
                ...(workingMemory !== undefined && { workingMemory }),
                ...(metadata && { metadata }),
              },
              $setOnInsert: {
                createdAt: now,
                ...(workingMemory === undefined && { workingMemory: '' }),
                ...(!metadata && { metadata: {} }),
              },
            },
            { upsert: true, returnDocument: 'after', session },
          ),
        );
        return toResource(row);
      }

      const updatedResource = {
        ...existingResource,
        workingMemory: workingMemory !== undefined ? workingMemory : existingResource.workingMemory,
        metadata: metadata ? { ...existingResource.metadata, ...metadata } : existingResource.metadata,
        updatedAt: new Date(),
      };

      const updateDoc: any = { updatedAt: updatedResource.updatedAt };

      if (workingMemory !== undefined) {
        updateDoc.workingMemory = workingMemory;
      }

      if (metadata) {
        updateDoc.metadata = updatedResource.metadata;
      }

      await withRunFence(this.#connector, check, session =>
        collection.updateOne({ id: resourceId }, { $set: updateDoc }, { session }),
      );

      return updatedResource;
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'UPDATE_RESOURCE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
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
    try {
      const collection = await this.getCollection(TABLE_THREADS);
      const result = await collection.findOne<any>({ id: threadId });
      if (!result || (resourceId !== undefined && result.resourceId !== resourceId)) {
        return null;
      }

      return toThread(result);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'GET_THREAD_BY_ID', 'FAILED'),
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
          id: createStorageErrorId('MONGODB', 'LIST_THREADS', 'INVALID_PAGE'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { page, ...(perPageInput !== undefined && { perPage: perPageInput }) },
        },
        error instanceof Error ? error : new Error('Invalid pagination parameters'),
      );
    }

    const perPage = normalizePerPage(perPageInput, 100);

    // Validate metadata keys to prevent prototype pollution and ensure safe key patterns
    try {
      this.validateMetadataKeys(filter?.metadata);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'LIST_THREADS', 'INVALID_METADATA_KEY'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { metadataKeys: filter?.metadata ? Object.keys(filter.metadata).join(', ') : '' },
        },
        error instanceof Error ? error : new Error('Invalid metadata key'),
      );
    }

    try {
      const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);
      const { field, direction } = this.parseOrderBy(orderBy);
      const collection = await this.getCollection(TABLE_THREADS);

      // Build MongoDB query object
      const query: any = {};

      // Add resourceId filter if provided
      if (filter?.resourceId) {
        query.resourceId = filter.resourceId;
      }

      // Add metadata filters if provided (AND logic)
      // MongoDB properly escapes dot notation keys in the driver
      if (filter?.metadata && Object.keys(filter.metadata).length > 0) {
        for (const [key, value] of Object.entries(filter.metadata)) {
          query[`metadata.${key}`] = value;
        }
      }

      const total = await collection.countDocuments(query);

      if (perPage === 0) {
        return {
          threads: [],
          total,
          page,
          perPage: perPageForResponse,
          hasMore: offset < total,
        };
      }

      // MongoDB sort: 1 = ASC, -1 = DESC
      const sortOrder = direction === 'ASC' ? 1 : -1;

      let cursor = collection
        .find(query)
        .sort({ [field]: sortOrder, id: sortOrder })
        .skip(offset);
      if (perPageInput !== false) {
        cursor = cursor.limit(perPage);
      }
      const threads = await cursor.toArray();

      return {
        threads: threads.map((thread: any) => ({
          id: thread.id,
          title: thread.title,
          resourceId: thread.resourceId,
          createdAt: formatDateForMongoDB(thread.createdAt),
          updatedAt: formatDateForMongoDB(thread.updatedAt),
          metadata: thread.metadata || {},
        })),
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
          id: createStorageErrorId('MONGODB', 'LIST_THREADS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            ...(filter?.resourceId && { resourceId: filter.resourceId }),
            hasMetadataFilter: !!filter?.metadata,
          },
        },
        error,
      );
      this.logger?.error?.(mastraError.toString());
      this.logger?.trackException?.(mastraError);
      throw mastraError;
    }
  }

  async saveThread({ thread, fence }: { thread: StorageThreadType; fence?: RunFence }): Promise<StorageThreadType> {
    assertNotQueueThreadId(thread.id, 'saveThread');
    try {
      const collection = await this.getCollection(TABLE_THREADS);
      const { createdAt, ...fields } = thread;
      // A re-save keeps the stored owner and createdAt. A thread of another resource stays as it is,
      // and we refuse the save instead of splitting ownership between the thread and its messages.
      // A filter on the owner would insert a second thread when the unique index is missing.
      const saved = await withRunFence(this.#connector, this.#runFenceCheck(fence, 'saveThread'), session =>
        collection.findOneAndUpdate(
          { id: thread.id },
          [
            {
              $replaceWith: {
                $cond: [
                  {
                    $eq: [
                      { $ifNull: ['$resourceId', { $literal: thread.resourceId }] },
                      { $literal: thread.resourceId },
                    ],
                  },
                  {
                    $mergeObjects: [
                      '$$ROOT',
                      { $literal: fields },
                      { createdAt: { $ifNull: ['$createdAt', { $literal: createdAt }] } },
                    ],
                  },
                  '$$ROOT',
                ],
              },
            },
          ],
          { upsert: true, returnDocument: 'after', session },
        ),
      );
      if (saved!.resourceId !== thread.resourceId) {
        throw new MastraError({
          id: createStorageErrorId('MONGODB', 'SAVE_THREAD', 'RESOURCE_ID_MISMATCH'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          text: `Thread ${thread.id} already exists and belongs to a different resource. Use updateThreadResourceId to move a thread and its messages to another resource.`,
          details: { threadId: thread.id, resourceId: thread.resourceId },
        });
      }
      return toThread(saved);
    } catch (error) {
      if (error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'SAVE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: thread.id },
        },
        error,
      );
    }
  }

  /**
   * Moves the thread and its messages in one transaction where the deployment has them. A standalone
   * server moves the thread after its messages: `Memory` skips a thread that already has the new
   * owner, so only then does calling it again finish a move that was cut short.
   */
  override async updateThreadResourceId({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId: string;
  }): Promise<StorageThreadType> {
    try {
      const threads = await this.getCollection(TABLE_THREADS);
      const messages = await this.getCollection(TABLE_MESSAGES);
      return await this.#connector.withTransaction(async session => {
        const moveMessages = () =>
          messages.updateMany(
            { thread_id: threadId, resourceId: { $ne: resourceId } },
            { $set: { resourceId } },
            { session },
          );
        if (!session && (await threads.findOne({ id: threadId }, { projection: { _id: 1 } }))) await moveMessages();
        const owner = { $literal: resourceId };
        const updatedAt = { $cond: [{ $eq: ['$resourceId', owner] }, '$updatedAt', new Date()] };
        const thread = await threads.findOneAndUpdate({ id: threadId }, [{ $set: { resourceId: owner, updatedAt } }], {
          returnDocument: 'after',
          session,
        });
        if (!thread) throw new Error(`Thread "${threadId}" not found`);
        // Without a transaction, this moves the messages saved since the first pass.
        await moveMessages();
        return toThread(thread);
      });
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'UPDATE_THREAD_RESOURCE_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId, resourceId },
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
    const notFound = () =>
      new MastraError({
        id: createStorageErrorId('MONGODB', 'UPDATE_THREAD', 'NOT_FOUND'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details: { threadId: id, status: 404 },
        text: `Thread ${id} not found`,
      });

    const now = new Date();
    if (metadata === undefined) {
      // Leave metadata alone: rewriting it from an earlier read would drop a
      // metadata write that landed in between.
      let updated: any;
      try {
        const collection = await this.getCollection(TABLE_THREADS);
        updated = await withRunFence(this.#connector, check, session =>
          collection.findOneAndUpdate(
            { id },
            { $set: { ...(title != null ? { title } : {}), updatedAt: now } },
            { returnDocument: 'after', session },
          ),
        );
      } catch (error) {
        if (isRunFenceConflictError(error)) throw error;
        throw new MastraError(
          {
            id: createStorageErrorId('MONGODB', 'UPDATE_THREAD', 'FAILED'),
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.THIRD_PARTY,
            details: { threadId: id },
          },
          error,
        );
      }
      if (!updated) throw notFound();
      return toThread(updated);
    }

    // Merge on the server in one update, so concurrent metadata merges from
    // other processes can't overwrite each other's keys.
    try {
      const collection = await this.getCollection(TABLE_THREADS);
      const merged = await withRunFence(this.#connector, check, session =>
        collection.findOneAndUpdate(
          { id, $or: [{ metadata: { $type: 'object' } }, { metadata: null }] },
          [
            {
              $set: {
                ...(title != null ? { title: { $literal: title } } : {}),
                metadata: { $mergeObjects: [{ $ifNull: ['$metadata', {}] }, { $literal: metadata }] },
                updatedAt: now,
              },
            },
          ],
          { returnDocument: 'after', session },
        ),
      );
      if (merged) return toThread(merged);
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'UPDATE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: id },
        },
        error,
      );
    }

    // Missing thread, or legacy metadata stored as a JSON string.
    const thread = await this.getThreadById({ threadId: id });
    if (!thread) throw notFound();

    const updatedThread = {
      ...thread,
      title: title ?? thread.title,
      metadata: {
        ...thread.metadata,
        ...metadata,
      },
      updatedAt: now,
    };

    try {
      const collection = await this.getCollection(TABLE_THREADS);
      await withRunFence(this.#connector, check, session =>
        collection.updateOne(
          { id },
          {
            $set: {
              title: updatedThread.title,
              metadata: updatedThread.metadata,
              updatedAt: now,
            },
          },
          { session },
        ),
      );
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'UPDATE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: id },
        },
        error,
      );
    }

    return updatedThread;
  }

  /**
   * Cross-process atomic metadata read-modify-write. Compare-and-swap rather than a
   * transaction, because standalone MongoDB servers have no transactions: the write only
   * applies if the metadata is still what `update` saw, otherwise it re-reads and retries.
   * `update` can therefore run more than once.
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
    const callbackError: { error?: unknown } = {};
    try {
      const collection = await this.getCollection(TABLE_THREADS);
      for (let attempt = 0; attempt < MAX_METADATA_CAS_ATTEMPTS; attempt++) {
        // A lagging secondary would keep returning metadata that can't match.
        const row = await collection.findOne<any>({ id }, { readPreference: 'primary' });
        if (!row || (resourceId !== undefined && row.resourceId !== resourceId)) return null;
        const thread: StorageThreadType = {
          ...toThread(row),
          // Copied so an `update` that edits metadata in place can't change the filter below.
          // Goes through BSON because structuredClone turns values like ObjectId into plain objects.
          metadata:
            typeof row.metadata === 'string'
              ? safelyParseJSON(row.metadata)
              : BSON.deserialize(BSON.serialize({ metadata: row.metadata })).metadata,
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
        const result = await withRunFence(this.#connector, check, session =>
          collection.updateOne(
            { id, metadata: { $eq: row.metadata ?? null } },
            { $set: { metadata: merged, updatedAt } },
            { session },
          ),
        );
        if (result.matchedCount > 0) return { ...thread, metadata: merged, updatedAt };
        await new Promise(resolve => setTimeout(resolve, Math.random() * Math.min(2 ** attempt, 50)));
      }
      throw new Error(`Thread ${id} metadata kept changing after ${MAX_METADATA_CAS_ATTEMPTS} attempts`);
    } catch (error) {
      if (error === callbackError.error || error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'UPDATE_THREAD_METADATA', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId: id },
        },
        error,
      );
    }
  }

  async deleteThread({ threadId }: { threadId: string }): Promise<void> {
    if (isQueueThreadId(threadId)) return;
    try {
      // Best-effort cascade, deliberately NOT wrapped in a transaction: a thread
      // can accumulate an unbounded number of messages, and a transactional
      // deleteMany is capped by transactionLifetimeLimitSeconds (60s default) and
      // must hold every delete in cache until commit — so a large thread would
      // abort and become permanently undeletable. A plain deleteMany commits
      // incrementally and always completes. Messages are removed before the thread
      // so the thread row is the linearization point: a crash mid-drain leaves the
      // thread re-deletable (deleteMany is idempotent), with only orphaned messages
      // keyed by a thread_id nothing queries as transient, sweepable residue.
      const collectionMessages = await this.getCollection(TABLE_MESSAGES);
      await collectionMessages.deleteMany({ thread_id: threadId });
      const collectionThreads = await this.getCollection(TABLE_THREADS);
      // The waiting signals are few, and go with the thread so that no send lands in between.
      const queueIds = [pendingQueueThreadId, takenQueueThreadId, queuedQueueThreadId].map(id => id(threadId));
      await this.#connector.withTransaction(async session => {
        await collectionMessages.deleteMany({ thread_id: { $in: queueIds } }, { session });
        await collectionThreads.deleteOne({ id: threadId }, { session });
      });
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'DELETE_THREAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId },
        },
        error,
      );
    }
  }

  async deleteMessages(messageIds: string[], options?: { fence?: RunFence }): Promise<void> {
    if (messageIds.length === 0) return;

    try {
      const messagesCollection = await this.getCollection(TABLE_MESSAGES);
      const threadsCollection = await this.getCollection(TABLE_THREADS);

      await withRunFence(this.#connector, this.#runFenceCheck(options?.fence, 'deleteMessages'), async session => {
        // Get unique thread IDs from messages before deleting
        // A waiting signal is not a message yet: only `cancelPendingSignals` removes it.
        const messagesToDelete = (
          await messagesCollection
            .find({ id: { $in: messageIds } }, { projection: { id: 1, thread_id: 1 }, session })
            .toArray()
        ).filter(row => !isQueueThreadId(row.thread_id));
        const threadIds = [...new Set(messagesToDelete.map((m: any) => m.thread_id))];

        // Delete the messages
        await messagesCollection.deleteMany({ id: { $in: messagesToDelete.map(m => m.id) } }, { session });

        // Update thread timestamps for affected threads
        if (threadIds.length > 0) {
          await threadsCollection.updateMany(
            { id: { $in: threadIds } },
            { $set: { updatedAt: new Date() } },
            { session },
          );
        }
      });
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'DELETE_MESSAGES', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { messageIds: JSON.stringify(messageIds) },
        },
        error,
      );
    }
  }

  async cloneThread(args: StorageCloneThreadInput): Promise<StorageCloneThreadOutput> {
    const { sourceThreadId, newThreadId: providedThreadId, resourceId, title, metadata, options } = args;

    const sourceThread = await this.getThreadById({ threadId: sourceThreadId });
    if (!sourceThread) {
      throw new MastraError({
        id: createStorageErrorId('MONGODB', 'CLONE_THREAD', 'SOURCE_NOT_FOUND'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: `Source thread with id ${sourceThreadId} not found`,
        details: { sourceThreadId },
      });
    }

    const newThreadId = providedThreadId || globalThis.crypto.randomUUID();
    assertNotQueueThreadId(newThreadId, 'cloneThread');

    const existingThread = await this.getThreadById({ threadId: newThreadId });
    if (existingThread) {
      throw new MastraError({
        id: createStorageErrorId('MONGODB', 'CLONE_THREAD', 'THREAD_EXISTS'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: `Thread with id ${newThreadId} already exists`,
        details: { newThreadId },
      });
    }

    try {
      const messagesCollection = await this.getCollection(TABLE_MESSAGES);

      // Build query filter
      const filter: Record<string, any> = { thread_id: sourceThreadId };

      if (options?.messageFilter?.startDate) {
        filter.createdAt = filter.createdAt || {};
        filter.createdAt.$gte =
          options.messageFilter.startDate instanceof Date
            ? options.messageFilter.startDate
            : new Date(options.messageFilter.startDate);
      }
      if (options?.messageFilter?.endDate) {
        filter.createdAt = filter.createdAt || {};
        filter.createdAt.$lte =
          options.messageFilter.endDate instanceof Date
            ? options.messageFilter.endDate
            : new Date(options.messageFilter.endDate);
      }
      if (options?.messageFilter?.messageIds && options.messageFilter.messageIds.length > 0) {
        filter.id = { $in: options.messageFilter.messageIds };
      }

      let query = messagesCollection.find(filter).sort({ createdAt: 1 });

      // Apply message limit (from most recent)
      let sourceMessages: any[];
      if (options?.messageLimit && options.messageLimit > 0) {
        // Get all matching, sort desc, limit, then reverse
        const limited = await messagesCollection
          .find(filter)
          .sort({ createdAt: -1 })
          .limit(options.messageLimit)
          .toArray();
        sourceMessages = limited.reverse();
      } else {
        sourceMessages = await query.toArray();
      }

      const now = new Date();
      const targetResourceId = resourceId || sourceThread.resourceId;

      const lastMessageId = sourceMessages.length > 0 ? sourceMessages[sourceMessages.length - 1]!.id : undefined;

      const cloneMetadata: ThreadCloneMetadata = {
        sourceThreadId,
        clonedAt: now,
        ...(lastMessageId && { lastMessageId }),
      };

      const newThread: StorageThreadType = {
        id: newThreadId,
        resourceId: targetResourceId,
        title: title || (sourceThread.title ? `Clone of ${sourceThread.title}` : ''),
        metadata: {
          ...metadata,
          clone: cloneMetadata,
        },
        createdAt: now,
        updatedAt: now,
      };

      // Save the new thread
      const threadsCollection = await this.getCollection(TABLE_THREADS);
      await threadsCollection.insertOne({ ...newThread });

      // Clone messages with new IDs
      const clonedMessages: MastraDBMessage[] = [];
      const messageIdMap: Record<string, string> = {};

      if (sourceMessages.length > 0) {
        const messageDocs: any[] = [];
        for (const sourceMsg of sourceMessages) {
          const newMessageId = globalThis.crypto.randomUUID();
          messageIdMap[sourceMsg.id] = newMessageId;

          let parsedContent = sourceMsg.content;
          if (typeof parsedContent === 'string') {
            try {
              parsedContent = JSON.parse(parsedContent);
            } catch {
              parsedContent = { format: 2, parts: [{ type: 'text', text: parsedContent }] };
            }
          }

          const newDoc = {
            id: newMessageId,
            thread_id: newThreadId,
            content: sourceMsg.content,
            role: sourceMsg.role,
            type: sourceMsg.type || 'v2',
            createdAt: sourceMsg.createdAt,
            resourceId: targetResourceId,
          };
          messageDocs.push(newDoc);

          clonedMessages.push({
            id: newMessageId,
            threadId: newThreadId,
            content: parsedContent,
            role: sourceMsg.role as MastraDBMessage['role'],
            type: sourceMsg.type || 'v2',
            createdAt: formatDateForMongoDB(sourceMsg.createdAt),
            resourceId: targetResourceId,
          });
        }
        try {
          await messagesCollection.insertMany(messageDocs);
        } catch (msgError) {
          // Compensating rollback: remove partially-inserted messages and the thread
          try {
            await messagesCollection.deleteMany({ thread_id: newThreadId });
          } catch {
            // best-effort cleanup
          }
          try {
            await threadsCollection.deleteOne({ id: newThreadId });
          } catch {
            // best-effort cleanup
          }
          throw msgError;
        }
      }

      return {
        thread: newThread,
        clonedMessages,
        messageIdMap,
      };
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'CLONE_THREAD', 'FAILED'),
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
  // The thread document holds the signal run and the rows live in the messages collection, so a
  // method that needs both runs in a transaction. Each one writes the thread (`signalRev`), which
  // makes any two of them conflict: reading it would let both commit. None of these methods
  // touches the thread's updatedAt.
  // ============================================

  /** Runs `write` in a transaction, fenced when `fence` is set, which must then be `runId`'s. */
  async #signalTransaction<T>(
    operation: string,
    write: (session: ClientSession) => Promise<T>,
    { fence, runId }: { fence?: RunFence; runId?: string } = {},
  ): Promise<T> {
    if (fence && fence.runId !== runId) throw new RunFenceConflictError(fence, operation);
    const check = fence && { claims: TABLE_MEMORY_RUN_FENCES, fence, operation };
    return check
      ? withRunFence(this.#connector, check, session => write(session!))
      : this.#connector.runTransaction(write);
  }

  /** The thread, or null, held until the transaction ends. */
  async #lockThread(session: ClientSession, threadId: string): Promise<any> {
    const threads = await this.getCollection(TABLE_THREADS);
    return threads.findOneAndUpdate({ id: threadId }, { $inc: { signalRev: 1 } }, { returnDocument: 'after', session });
  }

  async #moveSignalRows(session: ClientSession, from: string[], to: string): Promise<void> {
    const messages = await this.getCollection(TABLE_MESSAGES);
    await messages.updateMany({ thread_id: { $in: from } }, { $set: { thread_id: to } }, { session });
  }

  override async setSignalRun({ threadId, runId }: { threadId: string; runId: string }): Promise<void> {
    assertNotQueueThreadId(threadId, 'setSignalRun');
    try {
      const threads = await this.getCollection(TABLE_THREADS);
      await this.#signalTransaction('setSignalRun', async session => {
        const previous = await threads.findOneAndUpdate(
          { id: threadId },
          { $set: { signalRunId: runId }, $inc: { signalRev: 1 } },
          { returnDocument: 'before', session },
        );
        if (!previous || previous.signalRunId === runId) return;
        await this.#moveSignalRows(session, [queuedQueueThreadId(threadId)], pendingQueueThreadId(threadId));
      });
    } catch (error) {
      throw this.#pendingSignalError('SET_SIGNAL_RUN', error, { threadId, runId });
    }
  }

  override async tryAdmitSignalRun(args: TryAdmitSignalRunArgs): Promise<TryAdmitSignalRunResult> {
    const { threadId, fence, predecessor } = args;
    assertNotQueueThreadId(threadId, 'tryAdmitSignalRun');

    if (predecessor?.fence.runId === fence.runId) {
      throw new MastraError({
        id: createStorageErrorId('MONGODB', 'TRY_ADMIT_SIGNAL_RUN', 'INVALID_PREDECESSOR'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: 'A run cannot be its own predecessor',
        details: { threadId, runId: fence.runId },
      });
    }

    const admit = () => this.#connector.runTransaction(session => this.#admitSignalRun(session, args));
    try {
      return await admit().catch(error => {
        // Another server raised the predecessor's first fence in between.
        if (isDuplicateKeyError(error)) return admit();
        throw error;
      });
    } catch (error) {
      if (error instanceof SignalRunAdmissionRollback) return error.answer;
      if (error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw this.#pendingSignalError('TRY_ADMIT_SIGNAL_RUN', error, { threadId, runId: fence.runId });
    }
  }

  /** The steps of {@link tryAdmitSignalRun}. It has written by the first check, so every refusal must throw. */
  async #admitSignalRun(session: ClientSession, args: TryAdmitSignalRunArgs): Promise<TryAdmitSignalRunResult> {
    const { threadId, resourceId, fence, predecessor, resume } = args;
    const fences = await getRunClaims(this.#connector, TABLE_MEMORY_RUN_FENCES);
    const threads = await this.getCollection(TABLE_THREADS);
    const messages = await this.getCollection(TABLE_MESSAGES);

    const touched = await fences.updateOne(
      { _id: fence.runId, generation: fence.generation, ownerId: fence.ownerId, retiredAt: null },
      { $inc: { fencedWrites: 1 } },
      { session },
    );
    if (touched.matchedCount === 0) throw new RunFenceConflictError(fence, 'tryAdmitSignalRun');
    const predecessorRaised = predecessor ? await this.#raiseFenceIn(session, predecessor.fence) : false;

    const threadNotFound = () =>
      new MastraError({
        id: createStorageErrorId('MONGODB', 'TRY_ADMIT_SIGNAL_RUN', 'THREAD_NOT_FOUND'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: `Thread ${threadId} not found for resource ${resourceId}`,
        details: { threadId, resourceId },
      });
    const thread = await this.#lockThread(session, threadId);
    if (!thread) throw threadNotFound();

    // Before the resource check: a run may resume after its thread moved to another resource.
    const holder: string | null = thread.signalRunId ?? null;
    if (holder === fence.runId) throw new SignalRunAdmissionRollback({ acquired: true });
    if (thread.resourceId !== resourceId) throw threadNotFound();

    const isFree = predecessor ? predecessorRaised && holder === predecessor.fence.runId : holder === null;
    if (!isFree) throw new SignalRunAdmissionRollback({ acquired: false, holder });

    const pendingId = pendingQueueThreadId(threadId);
    const takenId = takenQueueThreadId(threadId);
    const queuedId = queuedQueueThreadId(threadId);

    if (predecessor) {
      await messages.deleteMany({ thread_id: takenId, id: { $in: predecessor.consumedIds } }, { session });
      await this.#moveSignalRows(session, [takenId], pendingId);
    }
    await this.#moveSignalRows(session, [queuedId], pendingId);
    await threads.updateOne({ id: threadId }, { $set: { signalRunId: fence.runId } }, { session });
    if (resume) await this.#moveSignalRows(session, [pendingId], queuedId);

    const inputIds = [...new Set(args.inputIds)];
    if (inputIds.length > 0) {
      const taken = await messages.updateMany(
        { thread_id: { $in: [pendingId, queuedId] }, id: { $in: inputIds } },
        { $set: { thread_id: takenId } },
        { session },
      );
      if (taken.matchedCount < inputIds.length) {
        throw new SignalRunAdmissionRollback({ acquired: false, holder, inputGone: true });
      }
    }
    return { acquired: true };
  }

  /** {@link raiseRunFence} inside a transaction, which a duplicate key would end. */
  async #raiseFenceIn(session: ClientSession, fence: RunFence): Promise<boolean> {
    const fences = await getRunClaims(this.#connector, TABLE_MEMORY_RUN_FENCES);
    const { runId, generation, ownerId } = fence;
    const current = await fences.findOne({ _id: runId }, { session });
    if (!current) {
      await fences.insertOne({ _id: runId, generation, ownerId, retiredAt: null }, { session });
      return true;
    }
    const isOurs = current.generation === generation && current.ownerId === ownerId;
    if (current.generation >= generation && !isOurs) return false;
    await fences.updateOne({ _id: runId }, { $set: { generation, ownerId, retiredAt: null } }, { session });
    return true;
  }

  override async getSignalRun({ threadId }: { threadId: string }): Promise<string | null> {
    assertNotQueueThreadId(threadId, 'getSignalRun');
    try {
      const threads = await this.getCollection(TABLE_THREADS);
      const thread = await threads.findOne(
        { id: threadId },
        { projection: { signalRunId: 1 }, readPreference: 'primary' },
      );
      return thread?.signalRunId ?? null;
    } catch (error) {
      throw this.#pendingSignalError('GET_SIGNAL_RUN', error, { threadId });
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
    const { id, threadId, resourceId } = message;
    if (!threadId) throw new Error('Thread ID is required');
    if (!resourceId) throw new Error('Resource ID is required');
    assertNotQueueThreadId(threadId, 'enqueuePendingSignal');

    const pendingId = pendingQueueThreadId(threadId);
    const queuedId = queuedQueueThreadId(threadId);
    try {
      const messages = await this.getCollection(TABLE_MESSAGES);
      // The row has no resource until the save moves it to its thread. An existing id, in any
      // thread or state, writes nothing.
      const insert = (rowThreadId: string, session?: ClientSession) =>
        messages.updateOne(
          { id },
          {
            $setOnInsert: {
              thread_id: rowThreadId,
              content: typeof message.content === 'object' ? JSON.stringify(message.content) : message.content,
              role: message.role,
              type: message.type || 'v2',
              createdAt: formatDateForMongoDB(message.createdAt || new Date()),
            },
          },
          { upsert: true, session },
        );
      const send = async (): Promise<PendingSignalEnqueueResult> => {
        if (toRunId === undefined && !queued) {
          await insert(pendingId);
          return 'accepted';
        }
        return this.#signalTransaction('enqueuePendingSignal', async session => {
          const thread = await this.#lockThread(session, threadId);
          if (toRunId !== undefined) {
            if (!thread || thread.resourceId !== resourceId) return 'thread-not-found';
            if (thread.signalRunId !== toRunId) return 'run-closed';
          }
          await insert(queued && thread?.signalRunId ? queuedId : pendingId, session);
          return 'accepted';
        });
      };
      return await send().catch(error => {
        // Another send of the id won the insert, so this one finds its row.
        if (isDuplicateKeyError(error)) return send();
        throw error;
      });
    } catch (error) {
      throw this.#pendingSignalError('ENQUEUE_PENDING_SIGNAL', error, { threadId, id });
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
    const takenId = takenQueueThreadId(threadId);
    try {
      const messages = await this.getCollection(TABLE_MESSAGES);
      return await this.#signalTransaction(
        'claimPendingSignals',
        async session => {
          const thread = await this.#lockThread(session, threadId);
          if (thread?.signalRunId !== runId) return [];
          await this.#moveSignalRows(session, [pendingQueueThreadId(threadId)], takenId);
          // Includes rows of a run that ended without its close: taken rows belong to the thread.
          const rows = await messages.find({ thread_id: takenId, id: { $nin: consumedIds } }, { session }).toArray();
          return this.#parseSignalRows(rows, thread);
        },
        { fence, runId },
      );
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#pendingSignalError('CLAIM_PENDING_SIGNALS', error, { threadId, runId });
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
    const takenId = takenQueueThreadId(threadId);
    try {
      const threads = await this.getCollection(TABLE_THREADS);
      const messages = await this.getCollection(TABLE_MESSAGES);
      await this.#signalTransaction(
        'closeSignalRun',
        async session => {
          const isSignalRun = (await this.#lockThread(session, threadId))?.signalRunId === runId;
          // With a fence, a run that was replaced deletes nothing: a row still taken belongs to the
          // run that replaced it.
          if (isSignalRun || !fence) {
            await messages.deleteMany({ thread_id: takenId, id: { $in: consumedIds } }, { session });
          }
          if (!isSignalRun) return;
          await this.#moveSignalRows(session, [takenId, queuedQueueThreadId(threadId)], pendingQueueThreadId(threadId));
          await threads.updateOne({ id: threadId }, { $unset: { signalRunId: '' } }, { session });
        },
        { fence, runId },
      );
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#pendingSignalError('CLOSE_SIGNAL_RUN', error, { threadId, runId });
    }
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
    const named = {
      thread_id: { $in: [pendingQueueThreadId(threadId), queuedQueueThreadId(threadId)] },
      id: { $in: ids },
    };
    try {
      const messages = await this.getCollection(TABLE_MESSAGES);
      return await this.#signalTransaction('cancelPendingSignals', async session => {
        const signalRunId = (await this.#lockThread(session, threadId))?.signalRunId;
        if (forRunId !== undefined && signalRunId && signalRunId !== forRunId) return [];
        const rows = await messages.find(named, { projection: { id: 1 }, session }).toArray();
        await messages.deleteMany(named, { session });
        const deleted = new Set(rows.map(row => row.id));
        return ids.filter(id => deleted.delete(id));
      });
    } catch (error) {
      throw this.#pendingSignalError('CANCEL_PENDING_SIGNALS', error, { threadId });
    }
  }

  override async listPendingSignals({ threadId }: { threadId: string }): Promise<MastraDBMessage[]> {
    assertNotQueueThreadId(threadId, 'listPendingSignals');
    try {
      const threads = await this.getCollection(TABLE_THREADS);
      const messages = await this.getCollection(TABLE_MESSAGES);
      // A plain query can miss a row that moves while it runs.
      return await this.#connector.readSnapshot(async session => {
        const thread = await threads.findOne({ id: threadId }, { session });
        const waiting = [pendingQueueThreadId(threadId), queuedQueueThreadId(threadId)];
        const rows = await messages.find({ thread_id: { $in: waiting } }, { session }).toArray();
        return this.#parseSignalRows(rows, thread ?? { id: threadId });
      });
    } catch (error) {
      throw this.#pendingSignalError('LIST_PENDING_SIGNALS', error, { threadId });
    }
  }

  /** Rows as messages of `thread` with its current resource, ordered by createdAt, then id in code unit order. */
  #parseSignalRows(rows: any[], thread: any): MastraDBMessage[] {
    return rows
      .map(row => {
        const { resourceId: _stored, ...message } = this.parseRow(row);
        const { id: threadId, resourceId } = thread;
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
        id: createStorageErrorId('MONGODB', operation, 'FAILED'),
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

  private parseOMDocument(doc: any): ObservationalMemoryRecord {
    return {
      id: doc.id,
      scope: doc.scope,
      threadId: doc.threadId || null,
      resourceId: doc.resourceId,
      createdAt: doc.createdAt instanceof Date ? doc.createdAt : new Date(doc.createdAt),
      updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt : new Date(doc.updatedAt),
      lastObservedAt: doc.lastObservedAt
        ? doc.lastObservedAt instanceof Date
          ? doc.lastObservedAt
          : new Date(doc.lastObservedAt)
        : undefined,
      originType: doc.originType || 'initial',
      generationCount: Number(doc.generationCount || 0),
      activeObservations: doc.activeObservations || '',
      // Handle new chunk-based structure
      bufferedObservationChunks: Array.isArray(doc.bufferedObservationChunks)
        ? doc.bufferedObservationChunks
        : undefined,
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
      lastBufferedAtTokens:
        typeof doc.lastBufferedAtTokens === 'number'
          ? doc.lastBufferedAtTokens
          : parseInt(String(doc.lastBufferedAtTokens ?? '0'), 10) || 0,
      lastBufferedAtTime: doc.lastBufferedAtTime ? new Date(doc.lastBufferedAtTime) : null,
      config: doc.config || {},
      metadata: doc.metadata || undefined,
      observedMessageIds: doc.observedMessageIds || undefined,
      observedTimezone: doc.observedTimezone || undefined,
      supersededBy: doc.supersededBy ?? null,
    };
  }

  async getObservationalMemory(threadId: string | null, resourceId: string): Promise<ObservationalMemoryRecord | null> {
    try {
      const collection = await this.getCollection(OM_TABLE);
      const doc = await this.#getHeadDoc(collection, this.getOMKey(threadId, resourceId));
      return doc ? this.parseOMDocument(doc) : null;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'GET_OBSERVATIONAL_MEMORY', 'FAILED'),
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
      const collection = await this.getCollection(OM_TABLE);

      const filter: Record<string, unknown> = { lookupKey };
      if (options?.recordId !== undefined) filter['id'] = options.recordId;
      if (options?.from || options?.to) {
        const createdAtFilter: Record<string, unknown> = {};
        if (options.from) createdAtFilter['$gte'] = options.from;
        if (options.to) createdAtFilter['$lte'] = options.to;
        filter['createdAt'] = createdAtFilter;
      }

      if (options?.groupId !== undefined) {
        const prefix = { $literal: `<observation-group id="${options.groupId}"` };
        filter['$expr'] = {
          $or: [
            { $gte: [{ $indexOfCP: [{ $ifNull: ['$activeObservations', ''] }, prefix] }, 0] },
            {
              $anyElementTrue: [
                {
                  $map: {
                    input: {
                      $cond: [{ $isArray: '$bufferedObservationChunks' }, '$bufferedObservationChunks', []],
                    },
                    as: 'chunk',
                    in: { $gte: [{ $indexOfCP: [{ $ifNull: ['$$chunk.observations', ''] }, prefix] }, 0] },
                  },
                },
              ],
            },
          ],
        };
      }
      if (options?.beforeGeneration !== undefined || options?.afterGeneration !== undefined) {
        filter['generationCount'] = {
          ...(options.beforeGeneration !== undefined ? { $lt: options.beforeGeneration } : {}),
          ...(options.afterGeneration !== undefined ? { $gt: options.afterGeneration } : {}),
        };
      }
      let cursor = collection
        .find(filter)
        .sort({ generationCount: options?.sortDirection === 'ASC' ? 1 : -1, createdAt: 1, id: 1 });
      if (options?.offset != null) {
        cursor = cursor.skip(options.offset);
      }
      const docs = await cursor.limit(limit).toArray();
      return docs.map((doc: any) => this.parseOMDocument(doc));
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'GET_OBSERVATIONAL_MEMORY_HISTORY', 'FAILED'),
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
      const collection = await this.getCollection(OM_TABLE);
      const existing = await this.#getHeadDoc(collection, lookupKey);
      if (existing) return this.parseOMDocument(existing);

      // The record id is never reused: a write addressed to a cleared record must not land on its
      // successor. Concurrent initializations instead converge on the document `_id`, which is
      // derived from the key and freed when the key is cleared: the `_id` index rejects every
      // insert after the first.
      const id = globalThis.crypto.randomUUID();
      const now = new Date();
      try {
        await collection.insertOne({
          _id: getGeneration0DocumentId(lookupKey) as any,
          id,
          lookupKey,
          scope: input.scope,
          resourceId: input.resourceId,
          threadId: input.threadId || null,
          activeObservations: '',
          activeObservationsPendingUpdate: null,
          originType: 'initial',
          config: input.config,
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
          supersededBy: null,
          createdAt: now,
          updatedAt: now,
        });
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
      }

      const head = await this.#getHeadDoc(collection, lookupKey);
      if (!head) {
        throw new MastraError({
          id: createStorageErrorId('MONGODB', 'INITIALIZE_OBSERVATIONAL_MEMORY', 'NOT_FOUND'),
          text: `Observational memory record not found after initialization: ${id}`,
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id },
        });
      }
      return this.parseOMDocument(head);
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'INITIALIZE_OBSERVATIONAL_MEMORY', 'FAILED'),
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
      const collection = await this.getCollection(OM_TABLE);
      await collection.insertOne({
        id: record.id,
        lookupKey,
        scope: record.scope,
        resourceId: record.resourceId,
        threadId: record.threadId || null,
        activeObservations: record.activeObservations || '',
        activeObservationsPendingUpdate: null,
        originType: record.originType || 'initial',
        config: record.config || null,
        generationCount: record.generationCount || 0,
        lastObservedAt: record.lastObservedAt || null,
        lastReflectionAt: null,
        pendingMessageTokens: record.pendingMessageTokens || 0,
        totalTokensObserved: record.totalTokensObserved || 0,
        observationTokenCount: record.observationTokenCount || 0,
        observedMessageIds: record.observedMessageIds || null,
        bufferedObservationChunks: Array.isArray(record.bufferedObservationChunks)
          ? record.bufferedObservationChunks
          : [],
        bufferedReflection: record.bufferedReflection || null,
        bufferedReflectionTokens: record.bufferedReflectionTokens ?? null,
        bufferedReflectionInputTokens: record.bufferedReflectionInputTokens ?? null,
        reflectedObservationLineCount: record.reflectedObservationLineCount ?? null,
        isObserving: record.isObserving || false,
        isReflecting: record.isReflecting || false,
        isBufferingObservation: record.isBufferingObservation || false,
        isBufferingReflection: record.isBufferingReflection || false,
        lastBufferedAtTokens: record.lastBufferedAtTokens || 0,
        lastBufferedAtTime: record.lastBufferedAtTime || null,
        observedTimezone: record.observedTimezone || null,
        metadata: record.metadata || null,
        supersededBy: record.supersededBy ?? null,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      });
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'INSERT_OBSERVATIONAL_MEMORY_RECORD', 'FAILED'),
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
      const collection = await this.getCollection(OM_TABLE);
      const safeTokenCount = Number.isFinite(input.tokenCount) && input.tokenCount >= 0 ? input.tokenCount : 0;

      for (let attempt = 1; attempt <= OM_MAX_CONDITIONAL_ATTEMPTS; attempt++) {
        const doc = await collection.findOne({ id: input.id });
        if (!doc) throw omNotFound('UPDATE_ACTIVE_OBSERVATIONS', input.id);
        if (doc.supersededBy) return { applied: false, reason: 'retired' };
        if (
          input.expectedActiveObservations !== undefined &&
          input.expectedActiveObservations !== (doc.activeObservations || '')
        ) {
          return { applied: false, reason: 'conflict' };
        }

        // The cursor never moves backward. The update applies only if nothing this decision read
        // has changed; otherwise re-read and decide again.
        const result = await withRunFence(
          this.#connector,
          this.#runFenceCheck(undefined, 'updateActiveObservations'),
          session =>
            collection.updateOne(
              { id: input.id, supersededBy: null, ...matchStoredFields(doc, ['activeObservations', 'lastObservedAt']) },
              {
                $set: {
                  activeObservations: input.observations,
                  lastObservedAt: maxObservationCursor(doc.lastObservedAt, input.lastObservedAt),
                  pendingMessageTokens: 0,
                  observationTokenCount: safeTokenCount,
                  observedMessageIds: input.observedMessageIds ?? null,
                  updatedAt: new Date(),
                },
                $inc: { totalTokensObserved: safeTokenCount },
              },
              { session },
            ),
        );
        if (result.matchedCount === 1) return { applied: true };
      }
      throw omConflict('UPDATE_ACTIVE_OBSERVATIONS', input.id);
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'UPDATE_ACTIVE_OBSERVATIONS', 'FAILED'),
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
      return await this.#rollOver(currentRecord, 'createReflectionGeneration', doc => {
        const stored = this.parseOMDocument(doc);
        const plan = planReflectionGenerationText({
          storedObservations: stored.activeObservations,
          storedObservationTokenCount: stored.observationTokenCount,
          snapshotObservations: currentRecord.activeObservations,
          snapshotObservationTokenCount: currentRecord.observationTokenCount,
          reflection: input.reflection,
          tokenCount: input.tokenCount,
        });
        // The text was rewritten (not only appended to) since the snapshot: the reflection is stale.
        if (!plan) return null;
        return {
          newId: input.newRecordId ?? globalThis.crypto.randomUUID(),
          mode: plan.mode,
          reflection: input.reflection,
          tokenCount: input.tokenCount,
          snapTextLength: (currentRecord.activeObservations ?? '').length,
          snapObservationTokenCount: currentRecord.observationTokenCount ?? 0,
          clearBufferedReflection: false,
          createdAt: new Date(),
          snapshotMetadata: currentRecord.metadata ?? null,
        };
      });
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'CREATE_REFLECTION_GENERATION', 'FAILED'),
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
      const collection = await this.getCollection(OM_TABLE);
      const result = await collection.updateOne({ id }, { $set: { isReflecting, updatedAt: new Date() } });

      if (result.matchedCount === 0) {
        throw new MastraError({
          id: createStorageErrorId('MONGODB', 'SET_REFLECTING_FLAG', 'NOT_FOUND'),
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
          id: createStorageErrorId('MONGODB', 'SET_REFLECTING_FLAG', 'FAILED'),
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
      const collection = await this.getCollection(OM_TABLE);
      const result = await collection.updateOne({ id }, { $set: { isObserving, updatedAt: new Date() } });

      if (result.matchedCount === 0) {
        throw new MastraError({
          id: createStorageErrorId('MONGODB', 'SET_OBSERVING_FLAG', 'NOT_FOUND'),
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
          id: createStorageErrorId('MONGODB', 'SET_OBSERVING_FLAG', 'FAILED'),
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
      const updateDoc: any = {
        isBufferingObservation: isBuffering,
        updatedAt: new Date(),
      };

      if (lastBufferedAtTokens !== undefined) {
        updateDoc.lastBufferedAtTokens = lastBufferedAtTokens;
      }

      await this.#updateLiveDoc(id, 'SET_BUFFERING_OBSERVATION_FLAG', { $set: updateDoc });
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'SET_BUFFERING_OBSERVATION_FLAG', 'FAILED'),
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
      const collection = await this.getCollection(OM_TABLE);
      const result = await collection.updateOne(
        { id },
        { $set: { isBufferingReflection: isBuffering, updatedAt: new Date() } },
      );

      if (result.matchedCount === 0) {
        throw new MastraError({
          id: createStorageErrorId('MONGODB', 'SET_BUFFERING_REFLECTION_FLAG', 'NOT_FOUND'),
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
          id: createStorageErrorId('MONGODB', 'SET_BUFFERING_REFLECTION_FLAG', 'FAILED'),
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
      const collection = await this.getCollection(OM_TABLE);
      await collection.deleteMany({ lookupKey });
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'CLEAR_OBSERVATIONAL_MEMORY', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { threadId, resourceId },
        },
        error,
      );
    }
  }

  async setPendingMessageTokens(id: string, tokenCount: number): Promise<void> {
    // Validate tokenCount before using in $set
    if (typeof tokenCount !== 'number' || !Number.isFinite(tokenCount) || tokenCount < 0) {
      throw new MastraError({
        id: createStorageErrorId('MONGODB', 'SET_PENDING_MESSAGE_TOKENS', 'INVALID_INPUT'),
        text: `Invalid tokenCount: must be a finite non-negative number, got ${tokenCount}`,
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        details: { id, tokenCount },
      });
    }

    try {
      await this.#updateLiveDoc(id, 'SET_PENDING_MESSAGE_TOKENS', {
        $set: { pendingMessageTokens: tokenCount, updatedAt: new Date() },
      });
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'SET_PENDING_MESSAGE_TOKENS', 'FAILED'),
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
      const collection = await this.getCollection(OM_TABLE);

      // Read current config
      const doc = await collection.findOne({ id: input.id }, { projection: { config: 1 } });

      if (!doc) {
        throw new MastraError({
          id: createStorageErrorId('MONGODB', 'UPDATE_OM_CONFIG', 'NOT_FOUND'),
          text: `Observational memory record not found: ${input.id}`,
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: input.id },
        });
      }

      const existing: Record<string, unknown> = (doc.config as Record<string, unknown>) ?? {};
      const merged = this.deepMergeConfig(existing, input.config);

      await collection.updateOne({ id: input.id }, { $set: { config: merged, updatedAt: new Date() } });
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'UPDATE_OM_CONFIG', 'FAILED'),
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
      const collection = await this.getCollection(OM_TABLE);

      // Create new chunk with ID and timestamp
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
      // A chunk stores max message time + 1ms; it is wholly covered iff cursor >= that − 1ms, so
      // it may be appended only while the stored cursor is strictly below that bound.
      const coverBound = new Date(new Date(input.chunk.lastObservedAt).getTime() - 1);
      const notCovered = { $or: [{ lastObservedAt: null }, { lastObservedAt: { $lt: coverBound } }] };
      const lastBufferedAtTime = input.lastBufferedAtTime ? new Date(input.lastBufferedAtTime) : undefined;

      let targetId = input.id;
      let hops = 0;
      let retries = 0;
      for (;;) {
        // One atomic conditional update carries every skip decision: live record, cycle not yet
        // stored, chunk not covered by the cursor, chunk list absent/null/array. `$literal` keeps
        // `$`-prefixed strings inside the chunk from being read as field paths.
        const result = await withRunFence(
          this.#connector,
          this.#runFenceCheck(undefined, 'updateBufferedObservations'),
          session =>
            collection.updateOne(
              {
                id: targetId,
                supersededBy: null,
                'bufferedObservationChunks.cycleId': { $ne: input.chunk.cycleId },
                ...notCovered,
                $and: [
                  {
                    $or: [
                      { bufferedObservationChunks: { $exists: false } },
                      { bufferedObservationChunks: null },
                      { bufferedObservationChunks: { $type: 'array' } },
                    ],
                  },
                ],
              },
              [
                {
                  $set: {
                    bufferedObservationChunks: {
                      $concatArrays: [{ $ifNull: ['$bufferedObservationChunks', []] }, { $literal: [newChunk] }],
                    },
                    ...(lastBufferedAtTime
                      ? { lastBufferedAtTime: { $max: ['$lastBufferedAtTime', { $literal: lastBufferedAtTime }] } }
                      : {}),
                    updatedAt: { $literal: new Date() },
                  },
                },
              ],
              { session },
            ),
        );
        if (result.matchedCount === 1) return { persisted: true, recordId: targetId };

        // Nothing matched: classify from the stored document.
        const doc = await collection.findOne({ id: targetId });
        if (!doc) throw omNotFound('UPDATE_BUFFERED_OBSERVATIONS', targetId);
        if (doc.supersededBy) {
          // A retired id is redirected to the head.
          const head = hops < OM_MAX_HEAD_HOPS ? await this.#getHeadDoc(collection, doc.lookupKey) : null;
          if (!head || head.supersededBy || head.id === targetId) throw omNoLiveHead(input.id);
          targetId = head.id;
          hops++;
          continue;
        }
        const stored = doc.bufferedObservationChunks;
        if (Array.isArray(stored) && stored.some((c: any) => c?.cycleId === input.chunk.cycleId)) {
          return { persisted: false, recordId: targetId };
        }
        if (isBufferedChunkCoveredByCursor(input.chunk.lastObservedAt, doc.lastObservedAt)) {
          return { persisted: false, recordId: targetId };
        }
        if (stored !== undefined && stored !== null && !Array.isArray(stored)) {
          // A legacy non-array value: replace it, conditioned on the exact stored value.
          const replaced = await withRunFence(
            this.#connector,
            this.#runFenceCheck(undefined, 'updateBufferedObservations'),
            session =>
              collection.updateOne(
                { id: targetId, supersededBy: null, bufferedObservationChunks: stored, ...notCovered },
                {
                  $set: {
                    bufferedObservationChunks: [newChunk],
                    ...(lastBufferedAtTime
                      ? { lastBufferedAtTime: maxObservationCursor(doc.lastBufferedAtTime, lastBufferedAtTime) }
                      : {}),
                    updatedAt: new Date(),
                  },
                },
                { session },
              ),
          );
          if (replaced.matchedCount === 1) return { persisted: true, recordId: targetId };
        }
        // A concurrent write changed a predicate field and the append is still allowed: retry.
        if (++retries >= OM_MAX_CONDITIONAL_ATTEMPTS) throw omConflict('UPDATE_BUFFERED_OBSERVATIONS', targetId);
      }
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'UPDATE_BUFFERED_OBSERVATIONS', 'FAILED'),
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
      const collection = await this.getCollection(OM_TABLE);
      const emptyResult: SwapBufferedToActiveResult = {
        chunksActivated: 0,
        messageTokensActivated: 0,
        observationTokensActivated: 0,
        messagesActivated: 0,
        activatedCycleIds: [],
        activatedMessageIds: [],
      };

      for (let attempt = 1; attempt <= OM_MAX_CONDITIONAL_ATTEMPTS; attempt++) {
        const doc = await collection.findOne({ id: input.id });
        if (!doc) throw omNotFound('SWAP_BUFFERED_TO_ACTIVE', input.id);
        // A retired record is frozen: activation reports it and writes nothing.
        if (doc.supersededBy) return { ...emptyResult, retired: true };

        // Activation always works on the stored list, so a chunk appended after the caller read
        // the record is never dropped. Caller-provided chunks only override token weights.
        const persistedChunks: BufferedObservationChunk[] = Array.isArray(doc.bufferedObservationChunks)
          ? doc.bufferedObservationChunks
          : [];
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

        // Split chunks: activate a stored prefix, keep the rest of the stored list.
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

        // Get existing values
        const existingActive = (doc.activeObservations as string) || '';
        const existingTokenCount = Number(doc.observationTokenCount || 0);

        // Calculate new values
        const boundary = `\n\n--- message boundary (${lastObservedAt.toISOString()}) ---\n\n`;
        const newActive = existingActive ? `${existingActive}${boundary}${activatedContent}` : activatedContent;
        const newTokenCount = existingTokenCount + activatedTokens;

        // NOTE: We intentionally do NOT add message IDs to observedMessageIds during buffered activation.
        // Buffered chunks represent observations of messages as they were at buffering time.
        // With streaming, messages grow after buffering, so we rely on lastObservedAt for filtering.
        // New content after lastObservedAt will be picked up in subsequent observations.

        // Decrement pending message tokens (clamped to zero)
        const existingPending = Number(doc.pendingMessageTokens || 0);
        const newPending = Math.max(0, existingPending - activatedMessageTokens);

        // Conditional update: applies only if every field this computation read is unchanged
        // (a concurrent append, activation, commit, or rollover makes it re-read and recompute).
        const updateResult = await withRunFence(
          this.#connector,
          this.#runFenceCheck(undefined, 'swapBufferedToActive'),
          session =>
            collection.updateOne(
              {
                id: input.id,
                supersededBy: null,
                ...matchStoredFields(doc, [
                  'bufferedObservationChunks',
                  'activeObservations',
                  'observationTokenCount',
                  'pendingMessageTokens',
                  'lastObservedAt',
                ]),
              },
              {
                $set: {
                  activeObservations: newActive,
                  observationTokenCount: newTokenCount,
                  pendingMessageTokens: newPending,
                  bufferedObservationChunks: remainingChunks,
                  // The stored cursor never moves backward (a sync observation may already be past this chunk).
                  lastObservedAt: maxObservationCursor(doc.lastObservedAt, lastObservedAt),
                  updatedAt: new Date(),
                },
              },
              { session },
            ),
        );
        if (updateResult.matchedCount === 0) continue;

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
      throw omConflict('SWAP_BUFFERED_TO_ACTIVE', input.id);
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'SWAP_BUFFERED_TO_ACTIVE', 'FAILED'),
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
      const collection = await this.getCollection(OM_TABLE);

      // First get current record to merge buffered content
      const doc = await collection.findOne({ id: input.id });
      if (!doc) {
        throw new MastraError({
          id: createStorageErrorId('MONGODB', 'UPDATE_BUFFERED_REFLECTION', 'NOT_FOUND'),
          text: `Observational memory record not found: ${input.id}`,
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: input.id },
        });
      }

      const existingContent = (doc.bufferedReflection as string) || '';
      const existingTokens = Number(doc.bufferedReflectionTokens || 0);
      const existingInputTokens = Number(doc.bufferedReflectionInputTokens || 0);

      // Merge content
      const newContent = existingContent ? `${existingContent}\n\n${input.reflection}` : input.reflection;
      const newTokens = existingTokens + input.tokenCount;
      const newInputTokens = existingInputTokens + input.inputTokenCount;

      const result = await withRunFence(
        this.#connector,
        this.#runFenceCheck(undefined, 'updateBufferedReflection'),
        session =>
          collection.updateOne(
            { id: input.id },
            {
              $set: {
                bufferedReflection: newContent,
                bufferedReflectionTokens: newTokens,
                bufferedReflectionInputTokens: newInputTokens,
                reflectedObservationLineCount: input.reflectedObservationLineCount,
                updatedAt: new Date(),
              },
            },
            { session },
          ),
      );

      if (result.matchedCount === 0) {
        throw new MastraError({
          id: createStorageErrorId('MONGODB', 'UPDATE_BUFFERED_REFLECTION', 'NOT_FOUND'),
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
          id: createStorageErrorId('MONGODB', 'UPDATE_BUFFERED_REFLECTION', 'FAILED'),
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
      // The id of the successor the latest `decide` planned; the rollover returns it only if that
      // plan's conditional freeze (which matches the stored buffer) won.
      const planned: { id?: string } = {};
      const result = await this.#rollOver(currentRecord, 'swapBufferedReflectionToActive', doc => {
        planned.id = undefined;
        const stored = this.parseOMDocument(doc);
        const bufferedReflection = stored.bufferedReflection || '';
        if (!bufferedReflection) {
          throw new MastraError({
            id: createStorageErrorId('MONGODB', 'SWAP_BUFFERED_REFLECTION_TO_ACTIVE', 'NO_CONTENT'),
            text: 'No buffered reflection to swap',
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.USER,
            details: { id: currentRecord.id },
          });
        }
        // Only appends may have happened since the caller's snapshot; a rewrite invalidates the
        // reflected line count.
        if (!isAppendOnlySince(stored.activeObservations, currentRecord.activeObservations)) return null;
        // The swap must consume the buffer and reflected line count the caller read; another
        // writer may have extended both since, which the activated text alone cannot reveal.
        if (!isBufferedReflectionUnchangedSince(stored, currentRecord)) return null;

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
        planned.id = input.newRecordId ?? globalThis.crypto.randomUUID();
        return {
          newId: planned.id,
          mode: 'equal' as const,
          reflection: newObservations,
          tokenCount,
          snapTextLength: (stored.activeObservations ?? '').length,
          snapObservationTokenCount: stored.observationTokenCount ?? 0,
          clearBufferedReflection: true,
          createdAt: new Date(),
        };
      });
      return result.id === planned.id ? withBufferedReflectionVerified(result, currentRecord) : result;
    } catch (error) {
      if (error instanceof MastraError) {
        throw error;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'SWAP_BUFFERED_REFLECTION_TO_ACTIVE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { id: input.currentRecord.id },
        },
        error,
      );
    }
  }

  /**
   * The head of a lookup key by the canonical order (`generationCount DESC, createdAt ASC, id ASC`).
   * A head that was fenced for rollover but whose successor insert never ran (crash, or still in
   * flight in another process) is rolled forward here, so every head read reaches the successor.
   */
  async #getHeadDoc(collection: OMCollection, lookupKey: string): Promise<any | null> {
    for (let hop = 0; hop <= OM_MAX_HEAD_HOPS; hop++) {
      const head = await collection.findOne({ lookupKey }, { sort: OM_HEAD_SORT });
      if (!head || !head.supersededBy || !head.pendingSuccessor) return head;
      await this.#completeRollover(collection, head, head.pendingSuccessor);
    }
    throw omNoLiveHead(lookupKey);
  }

  /**
   * A single-document update aimed at a live record. A retired (or concurrently fenced) id is
   * redirected to the head, at most `OM_MAX_HEAD_HOPS` times.
   */
  async #updateLiveDoc(id: string, operation: string, update: Record<string, unknown>): Promise<string> {
    const collection = await this.getCollection(OM_TABLE);
    let targetId = id;
    for (let hop = 0; hop <= OM_MAX_HEAD_HOPS; hop++) {
      // `supersededBy: null` also matches legacy documents that have no such field.
      const result = await collection.updateOne({ id: targetId, supersededBy: null }, update);
      if (result.matchedCount === 1) return targetId;
      const doc = await collection.findOne({ id: targetId }, { projection: { lookupKey: 1, supersededBy: 1 } });
      if (!doc) throw omNotFound(operation, targetId);
      if (!doc.supersededBy) continue;
      const head = await this.#getHeadDoc(collection, doc.lookupKey);
      if (!head || head.supersededBy || head.id === targetId) throw omNoLiveHead(id);
      targetId = head.id;
    }
    throw omNoLiveHead(id);
  }

  /**
   * Roll the live record `currentRecord.id` over to a new generation.
   *
   * 1. Read the stored document and decide (`decide` returns the successor inputs, or `null`
   *    when the snapshot is stale).
   * 2. Fence: one conditional update sets `supersededBy` and the small `pendingSuccessor`
   *    payload, matching only if the fields the decision read are unchanged. From here the old
   *    document is frozen — no lifecycle write matches it — so its pre-image is its final state.
   * 3. Insert the successor built purely from that pre-image, then clear the old document's
   *    chunks (they moved) and `pendingSuccessor`.
   *
   * A crash between 2 and 3 is finished by the next head read (`#getHeadDoc`) or startup.
   */
  async #rollOver(
    currentRecord: ObservationalMemoryRecord,
    operation: 'createReflectionGeneration' | 'swapBufferedReflectionToActive',
    decide: (doc: any) => PendingSuccessor | null,
  ): Promise<ObservationalMemoryRecord> {
    const collection = await this.getCollection(OM_TABLE);
    for (let attempt = 1; attempt <= OM_MAX_CONDITIONAL_ATTEMPTS; attempt++) {
      const doc = await collection.findOne({ id: currentRecord.id });
      if (!doc) return currentRecord;
      // A retired snapshot creates nothing; the caller adopts the head.
      if (doc.supersededBy) {
        const head = await this.#getHeadDoc(collection, doc.lookupKey);
        return head ? this.parseOMDocument(head) : currentRecord;
      }
      const pending = decide(doc);
      if (!pending) return this.parseOMDocument(doc);

      const frozen = await withRunFence(this.#connector, this.#runFenceCheck(undefined, operation), session =>
        collection.findOneAndUpdate(
          {
            id: doc.id,
            supersededBy: null,
            ...matchStoredFields(doc, [
              'activeObservations',
              'observationTokenCount',
              'bufferedReflection',
              'reflectedObservationLineCount',
            ]),
          },
          { $set: { supersededBy: pending.newId, pendingSuccessor: pending } },
          { returnDocument: 'before', session },
        ),
      );
      if (!frozen) continue;
      return this.parseOMDocument(await this.#completeRollover(collection, frozen, pending));
    }
    throw omConflict('CREATE_REFLECTION_GENERATION', currentRecord.id);
  }

  /** Insert the successor of a fenced document (idempotent) and clean up the old document. */
  async #completeRollover(collection: OMCollection, frozen: any, pending: PendingSuccessor): Promise<any> {
    try {
      await collection.insertOne(buildSuccessorDocument(frozen, pending));
    } catch (error) {
      // Already inserted (by this rollover's retry or a concurrent roll-forward).
      if (!isDuplicateKeyError(error)) throw error;
    }
    await collection.updateOne(
      { id: frozen.id, supersededBy: pending.newId },
      {
        $set: {
          bufferedObservationChunks: [],
          ...(pending.clearBufferedReflection
            ? {
                bufferedReflection: null,
                bufferedReflectionTokens: null,
                bufferedReflectionInputTokens: null,
                reflectedObservationLineCount: null,
              }
            : {}),
          updatedAt: new Date(),
        },
        $unset: { pendingSuccessor: '' },
      },
    );
    const successor = await collection.findOne({ id: pending.newId });
    if (!successor) throw omNotFound('CREATE_REFLECTION_GENERATION', pending.newId);
    return successor;
  }

  /**
   * Startup maintenance for the `supersededBy` marker:
   * - finish rollovers interrupted after the fence (insert the successor if missing, clean up);
   * - for keys with more than one live document (left by older adapter versions, which never set
   *   `supersededBy`), retire every live document that sorts after the canonical head. The head's
   *   ordering key is embedded in the filter, so a document created by a concurrent rollover
   *   (a newer generation) never matches.
   */
  async #maintainSupersededBy(): Promise<void> {
    const collection = await this.getCollection(OM_TABLE);
    const interrupted = await collection
      .find({ supersededBy: { $nin: [null] }, pendingSuccessor: { $exists: true } })
      .toArray();
    for (const doc of interrupted) {
      await this.#completeRollover(collection, doc, doc.pendingSuccessor);
    }

    // A head fenced for rollover still counts here: between the fence and the successor insert,
    // the key would otherwise show a single live document and be skipped, leaving an older legacy
    // document live beside the successor once it lands.
    const keys = await collection
      .aggregate<{ _id: string }>([
        { $match: { $or: [{ supersededBy: null }, { pendingSuccessor: { $exists: true } }] } },
        { $group: { _id: '$lookupKey', live: { $sum: 1 } } },
        { $match: { live: { $gt: 1 } } },
      ])
      .toArray();
    for (const { _id: lookupKey } of keys) {
      const head = await this.#getHeadDoc(collection, lookupKey);
      if (!head || head.supersededBy) continue;
      await collection.updateMany(
        {
          lookupKey,
          supersededBy: null,
          $or: [
            { generationCount: { $lt: head.generationCount } },
            { generationCount: head.generationCount, createdAt: { $gt: head.createdAt } },
            { generationCount: head.generationCount, createdAt: head.createdAt, id: { $gt: head.id } },
          ],
        },
        { $set: { supersededBy: head.id } },
      );
    }
  }

  /**
   * Cross-process rollover and initialization rely on the unique `id` index (a duplicate insert
   * of the same successor or generation-0 id must fail). Warn once if it is missing, e.g. under
   * `skipDefaultIndexes`.
   */
  async #warnIfOMIdIndexMissing(): Promise<void> {
    try {
      const collection = await this.getCollection(OM_TABLE);
      // NamespaceNotFound (26): the collection does not exist yet, so it has no indexes either.
      const indexes = await collection
        .listIndexes()
        .toArray()
        .catch((error: { code?: number }) => (error?.code === 26 ? [] : Promise.reject(error)));
      const hasUniqueId = indexes.some(
        (index: any) => index.unique && Object.keys(index.key ?? {}).length === 1 && index.key.id === 1,
      );
      if (!hasUniqueId) {
        this.logger?.warn?.(
          `MongoDB collection "${OM_TABLE}" has no unique index on { id: 1 }. Observational memory needs it to stay ` +
            `consistent when several processes write the same thread or resource. Create it with ` +
            `db.${OM_TABLE}.createIndex({ id: 1 }, { unique: true }).`,
        );
      }
    } catch (error) {
      this.logger?.warn?.(`Could not list indexes on MongoDB collection "${OM_TABLE}":`, error);
    }
  }
}
