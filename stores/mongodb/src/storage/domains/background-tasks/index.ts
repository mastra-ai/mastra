import type {
  BackgroundTask,
  BackgroundTaskStatus,
  TaskFilter,
  TaskListResult,
  UpdateBackgroundTask,
  UpdateBackgroundTaskOptions,
} from '@mastra/core/background-tasks';
import { BackgroundTasksStorage, TABLE_BACKGROUND_TASKS } from '@mastra/core/storage';
import type { PruneOptions, PruneResult, RetentionTablesDescriptor, TableRetentionPolicy } from '@mastra/core/storage';
import type { MongoDBConnector } from '../../connectors/MongoDBConnector';
import { resolveMongoDBConfig } from '../../db';
import { resolveTargets, runPrune } from '../../retention';
import type { MongoDBDomainConfig, MongoDBIndexConfig } from '../../types';

function toDoc(task: BackgroundTask): Record<string, any> {
  return {
    id: task.id,
    tool_call_id: task.toolCallId,
    tool_name: task.toolName,
    agent_id: task.agentId,
    thread_id: task.threadId ?? null,
    resource_id: task.resourceId ?? null,
    run_id: task.runId,
    status: task.status,
    args: task.args,
    result: task.result ?? null,
    error: task.error ?? null,
    suspend_payload: task.suspendPayload ?? null,
    retry_count: task.retryCount,
    max_retries: task.maxRetries,
    delivery_attempts: task.deliveryAttempts ?? null,
    max_delivery_attempts: task.maxDeliveryAttempts ?? null,
    timeout_ms: task.timeoutMs,
    createdAt: task.createdAt.toISOString(),
    startedAt: task.startedAt?.toISOString() ?? null,
    suspendedAt: task.suspendedAt?.toISOString() ?? null,
    completedAt: task.completedAt?.toISOString() ?? null,
    ownerId: task.ownerId ?? null,
    leaseExpiresAt: task.leaseExpiresAt?.toISOString() ?? null,
    expiresAt: task.expiresAt?.toISOString() ?? null,
    metadata: task.metadata ?? null,
  };
}

function fromDoc(doc: Record<string, any>): BackgroundTask {
  return {
    id: doc.id,
    status: doc.status as BackgroundTaskStatus,
    toolName: doc.tool_name,
    toolCallId: doc.tool_call_id,
    args: doc.args ?? {},
    agentId: doc.agent_id,
    threadId: doc.thread_id ?? undefined,
    resourceId: doc.resource_id ?? undefined,
    runId: doc.run_id ?? '',
    result: doc.result ?? undefined,
    error: doc.error ?? undefined,
    suspendPayload: doc.suspend_payload ?? undefined,
    retryCount: Number(doc.retry_count ?? 0),
    maxRetries: Number(doc.max_retries ?? 0),
    deliveryAttempts: doc.delivery_attempts != null ? Number(doc.delivery_attempts) : undefined,
    maxDeliveryAttempts: doc.max_delivery_attempts != null ? Number(doc.max_delivery_attempts) : undefined,
    timeoutMs: Number(doc.timeout_ms ?? 300_000),
    createdAt: new Date(doc.createdAt),
    startedAt: doc.startedAt ? new Date(doc.startedAt) : undefined,
    suspendedAt: doc.suspendedAt ? new Date(doc.suspendedAt) : undefined,
    completedAt: doc.completedAt ? new Date(doc.completedAt) : undefined,
    ownerId: doc.ownerId ?? undefined,
    leaseExpiresAt: doc.leaseExpiresAt ? new Date(doc.leaseExpiresAt) : undefined,
    expiresAt: doc.expiresAt ? new Date(doc.expiresAt) : undefined,
    metadata: doc.metadata ?? undefined,
  };
}

export class BackgroundTasksStorageMongoDB extends BackgroundTasksStorage {
  override readonly supportsTaskExpiry = true;
  #connector: MongoDBConnector;
  #skipDefaultIndexes?: boolean;
  #indexes?: MongoDBIndexConfig[];

  static readonly MANAGED_COLLECTIONS = [TABLE_BACKGROUND_TASKS] as const;

  /**
   * Anchor is `completedAt`, so age is measured from task completion; it stays
   * `null` while a task is in-flight, and `null $lt cutoff` never matches, so
   * pending/running tasks are never pruned regardless of age.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    backgroundTasks: { table: TABLE_BACKGROUND_TASKS, column: 'completedAt', indexed: true },
  };

  constructor(config: MongoDBDomainConfig) {
    super();
    this.#connector = resolveMongoDBConfig(config);
    this.#skipDefaultIndexes = config.skipDefaultIndexes;
    this.#indexes = config.indexes?.filter(idx =>
      (BackgroundTasksStorageMongoDB.MANAGED_COLLECTIONS as readonly string[]).includes(idx.collection),
    );
  }

  private async getCollection() {
    return this.#connector.getCollection(TABLE_BACKGROUND_TASKS);
  }

  /**
   * Delete tasks completed longer ago than the policy's `maxAge`, batched.
   * `completedAt` is stored as an ISO-8601 string (see `toDoc`), so the cutoff
   * uses the `iso` encoding — lexicographic `$lt` on ISO strings is time-ordered.
   */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const targets = resolveTargets({
      policies,
      descriptor: BackgroundTasksStorageMongoDB.retentionTables,
      order: ['backgroundTasks'],
      encodings: { backgroundTasks: 'iso' },
    });
    return runPrune({ connector: this.#connector, domain: 'backgroundTasks', targets, options, logger: this.logger });
  }

  getDefaultIndexDefinitions(): MongoDBIndexConfig[] {
    return [
      { collection: TABLE_BACKGROUND_TASKS, keys: { id: 1 }, options: { unique: true } },
      { collection: TABLE_BACKGROUND_TASKS, keys: { status: 1, createdAt: 1 } },
      { collection: TABLE_BACKGROUND_TASKS, keys: { agent_id: 1, status: 1 } },
      { collection: TABLE_BACKGROUND_TASKS, keys: { thread_id: 1, createdAt: 1 } },
      { collection: TABLE_BACKGROUND_TASKS, keys: { tool_call_id: 1 } },
    ];
  }

  async createDefaultIndexes(): Promise<void> {
    if (this.#skipDefaultIndexes) return;
    for (const indexDef of this.getDefaultIndexDefinitions()) {
      try {
        const collection = await this.getCollection();
        await collection.createIndex(indexDef.keys, indexDef.options);
      } catch (error) {
        this.logger?.warn?.(`Failed to create index on ${TABLE_BACKGROUND_TASKS}:`, error);
      }
    }
  }

  async createCustomIndexes(): Promise<void> {
    if (!this.#indexes || this.#indexes.length === 0) return;
    for (const indexDef of this.#indexes) {
      try {
        const collection = await this.getCollection();
        await collection.createIndex(indexDef.keys, indexDef.options);
      } catch (error) {
        this.logger?.warn?.(`Failed to create custom index on ${TABLE_BACKGROUND_TASKS}:`, error);
      }
    }
  }

  async init(): Promise<void> {
    await this.createDefaultIndexes();
    await this.createCustomIndexes();
  }

  async dangerouslyClearAll(): Promise<void> {
    const collection = await this.getCollection();
    await collection.deleteMany({});
  }

  async createTask(task: BackgroundTask): Promise<void> {
    const collection = await this.getCollection();
    await collection.insertOne(toDoc(task));
  }

  async updateTask(
    taskId: string,
    update: UpdateBackgroundTask,
    options?: UpdateBackgroundTaskOptions,
  ): Promise<boolean> {
    const $set: Record<string, any> = {};

    if ('status' in update) $set.status = update.status;
    if ('result' in update) $set.result = update.result ?? null;
    if ('error' in update) $set.error = update.error ?? null;
    if ('suspendPayload' in update) $set.suspend_payload = update.suspendPayload ?? null;
    if ('retryCount' in update) $set.retry_count = update.retryCount;
    if ('deliveryAttempts' in update) $set.delivery_attempts = update.deliveryAttempts ?? null;
    if ('maxDeliveryAttempts' in update) $set.max_delivery_attempts = update.maxDeliveryAttempts ?? null;
    if ('startedAt' in update) $set.startedAt = update.startedAt?.toISOString() ?? null;
    if ('suspendedAt' in update) $set.suspendedAt = update.suspendedAt?.toISOString() ?? null;
    if ('completedAt' in update) $set.completedAt = update.completedAt?.toISOString() ?? null;
    if ('ownerId' in update) $set.ownerId = update.ownerId ?? null;
    if ('leaseExpiresAt' in update) $set.leaseExpiresAt = update.leaseExpiresAt?.toISOString() ?? null;
    if ('expiresAt' in update) $set.expiresAt = update.expiresAt?.toISOString() ?? null;
    if ('metadata' in update) $set.metadata = update.metadata ?? null;

    if (Object.keys($set).length === 0) return false;

    const filter: Record<string, any> = { id: taskId };
    if (options?.expectedStatus) filter.status = options.expectedStatus;
    if (options?.expectedOwnerId !== undefined) filter.ownerId = options.expectedOwnerId;
    if (options?.expectedLeaseExpiresAt !== undefined) {
      filter.leaseExpiresAt = options.expectedLeaseExpiresAt?.toISOString() ?? null;
    }
    if (options?.expectedSuspendedAt !== undefined) {
      filter.suspendedAt = options.expectedSuspendedAt?.toISOString() ?? null;
    }

    const collection = await this.getCollection();
    const result = await collection.updateOne(filter, { $set });
    return result.matchedCount > 0;
  }

  async getTask(taskId: string): Promise<BackgroundTask | null> {
    const collection = await this.getCollection();
    const doc = await collection.findOne({ id: taskId });
    return doc ? fromDoc(doc) : null;
  }

  async listTasks(filter: TaskFilter): Promise<TaskListResult> {
    const query: Record<string, any> = {};

    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      query.status = statuses.length === 1 ? statuses[0] : { $in: statuses };
    }
    if (filter.agentId) query.agent_id = filter.agentId;
    if (filter.threadId) query.thread_id = filter.threadId;
    if (filter.resourceId) query.resource_id = filter.resourceId;
    if (filter.runId) query.run_id = filter.runId;
    if (filter.toolName) query.tool_name = filter.toolName;
    if (filter.toolCallId) query.tool_call_id = filter.toolCallId;
    // Date range filtering
    const dateCol =
      filter.dateFilterBy === 'startedAt'
        ? 'startedAt'
        : filter.dateFilterBy === 'suspendedAt'
          ? 'suspendedAt'
          : filter.dateFilterBy === 'completedAt'
            ? 'completedAt'
            : filter.dateFilterBy === 'expiresAt'
              ? 'expiresAt'
              : 'createdAt';
    if (filter.hasExpiresAt !== undefined) {
      // `null` also matches documents written before the field existed.
      query.expiresAt = filter.hasExpiresAt ? { $ne: null } : { $eq: null };
    }
    if (filter.fromDate) {
      query[dateCol] = { ...(query[dateCol] || {}), $gte: filter.fromDate.toISOString() };
    }
    if (filter.toDate) {
      query[dateCol] = { ...(query[dateCol] || {}), $lt: filter.toDate.toISOString() };
    }

    const orderCol =
      filter.orderBy === 'startedAt'
        ? 'startedAt'
        : filter.orderBy === 'suspendedAt'
          ? 'suspendedAt'
          : filter.orderBy === 'completedAt'
            ? 'completedAt'
            : 'createdAt';
    const direction = filter.orderDirection === 'desc' ? -1 : 1;

    const collection = await this.getCollection();
    const total = await collection.countDocuments(query);

    let cursor = collection.find(query).sort({ [orderCol]: direction });

    if (filter.perPage != null) {
      if (filter.page != null) {
        cursor = cursor.skip(filter.page * filter.perPage);
      }
      cursor = cursor.limit(filter.perPage);
    }

    const docs = await cursor.toArray();
    return { tasks: docs.map(fromDoc), total };
  }

  async deleteTask(taskId: string): Promise<void> {
    const collection = await this.getCollection();
    await collection.deleteOne({ id: taskId });
  }

  async deleteTasks(filter: TaskFilter): Promise<void> {
    const query: Record<string, any> = {};

    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      query.status = statuses.length === 1 ? statuses[0] : { $in: statuses };
    }
    // Date range filtering
    const dateCol =
      filter.dateFilterBy === 'startedAt'
        ? 'startedAt'
        : filter.dateFilterBy === 'suspendedAt'
          ? 'suspendedAt'
          : filter.dateFilterBy === 'completedAt'
            ? 'completedAt'
            : filter.dateFilterBy === 'expiresAt'
              ? 'expiresAt'
              : 'createdAt';
    if (filter.hasExpiresAt !== undefined) {
      // `null` also matches documents written before the field existed.
      query.expiresAt = filter.hasExpiresAt ? { $ne: null } : { $eq: null };
    }
    if (filter.fromDate) {
      query[dateCol] = { ...(query[dateCol] || {}), $gte: filter.fromDate.toISOString() };
    }
    if (filter.toDate) {
      query[dateCol] = { ...(query[dateCol] || {}), $lt: filter.toDate.toISOString() };
    }
    if (filter.agentId) query.agent_id = filter.agentId;
    if (filter.threadId) query.thread_id = filter.threadId;
    if (filter.resourceId) query.resource_id = filter.resourceId;
    if (filter.runId) query.run_id = filter.runId;
    if (filter.toolName) query.tool_name = filter.toolName;
    if (filter.toolCallId) query.tool_call_id = filter.toolCallId;

    if (Object.keys(query).length === 0) return; // Safety: don't delete everything

    const collection = await this.getCollection();
    await collection.deleteMany(query);
  }

  async getRunningCount(): Promise<number> {
    const collection = await this.getCollection();
    return collection.countDocuments({ status: 'running' });
  }

  async getRunningCountByAgent(agentId: string): Promise<number> {
    const collection = await this.getCollection();
    return collection.countDocuments({ status: 'running', agent_id: agentId });
  }
}
