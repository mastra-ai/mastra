import type { Connection, IntoSql } from '@lancedb/lancedb';
import type {
  BackgroundTask,
  BackgroundTaskStatus,
  TaskFilter,
  TaskListResult,
  UpdateBackgroundTask,
  UpdateBackgroundTaskOptions,
} from '@mastra/core/background-tasks';
import { BackgroundTasksStorage, TABLE_BACKGROUND_TASKS, TABLE_SCHEMAS } from '@mastra/core/storage';
import { LanceDB, resolveLanceConfig } from '../../db';
import type { LanceDomainConfig } from '../../db';

/**
 * Serializes a JSON column value for LanceDB.
 *
 * The column stores a JSON document for every value, not just objects: a bare
 * string or number written as-is was read back as a different type (`'42'`
 * became the number `42`). `fromRecord` parses any string it reads, so encoding
 * every defined value keeps that round-trip lossless.
 *
 * `undefined`/`null` stay unset so a cleared column stays cleared instead of
 * becoming the JSON string `'undefined'`. See mastra-ai/mastra#31613.
 */
function serializeJson(v: unknown): any {
  if (v === undefined || v === null) return undefined;
  return JSON.stringify(v);
}

function toRecord(task: BackgroundTask): Record<string, any> {
  return {
    id: task.id,
    tool_call_id: task.toolCallId,
    tool_name: task.toolName,
    agent_id: task.agentId,
    thread_id: task.threadId ?? '',
    resource_id: task.resourceId ?? '',
    run_id: task.runId,
    status: task.status,
    args: serializeJson(task.args),
    result: serializeJson(task.result),
    error: serializeJson(task.error),
    suspend_payload: serializeJson(task.suspendPayload),
    retry_count: task.retryCount,
    max_retries: task.maxRetries,
    delivery_attempts: task.deliveryAttempts ?? null,
    max_delivery_attempts: task.maxDeliveryAttempts ?? null,
    timeout_ms: task.timeoutMs,
    createdAt: task.createdAt,
    startedAt: task.startedAt ?? new Date(0),
    suspendedAt: task.suspendedAt ?? new Date(0),
    completedAt: task.completedAt ?? new Date(0),
    ownerId: task.ownerId ?? null,
    leaseExpiresAt: task.leaseExpiresAt ?? null,
    expiresAt: task.expiresAt ?? null,
    metadata: serializeJson(task.metadata) ?? null,
  };
}

function fromRecord(row: Record<string, any>): BackgroundTask {
  const parseJson = (val: unknown): any => {
    if (val == null || val === '') return undefined;
    if (typeof val === 'string') {
      try {
        return JSON.parse(val);
      } catch {
        return val;
      }
    }
    return val;
  };

  const startedAt = row.startedAt instanceof Date ? row.startedAt : row.startedAt ? new Date(row.startedAt) : undefined;
  const suspendedAt =
    row.suspendedAt instanceof Date ? row.suspendedAt : row.suspendedAt ? new Date(row.suspendedAt) : undefined;
  const completedAt =
    row.completedAt instanceof Date ? row.completedAt : row.completedAt ? new Date(row.completedAt) : undefined;
  const leaseExpiresAt =
    row.leaseExpiresAt instanceof Date
      ? row.leaseExpiresAt
      : row.leaseExpiresAt
        ? new Date(row.leaseExpiresAt)
        : undefined;
  const expiresAt = row.expiresAt instanceof Date ? row.expiresAt : row.expiresAt ? new Date(row.expiresAt) : undefined;

  return {
    id: String(row.id),
    status: String(row.status) as BackgroundTaskStatus,
    toolName: String(row.tool_name),
    toolCallId: String(row.tool_call_id),
    args: parseJson(row.args) ?? {},
    agentId: String(row.agent_id),
    threadId: row.thread_id && row.thread_id !== '' ? String(row.thread_id) : undefined,
    resourceId: row.resource_id && row.resource_id !== '' ? String(row.resource_id) : undefined,
    runId: row.run_id ?? '',
    result: parseJson(row.result),
    error: parseJson(row.error),
    suspendPayload: parseJson(row.suspend_payload),
    retryCount: Number(row.retry_count ?? 0),
    maxRetries: Number(row.max_retries ?? 0),
    deliveryAttempts: row.delivery_attempts != null ? Number(row.delivery_attempts) : undefined,
    maxDeliveryAttempts: row.max_delivery_attempts != null ? Number(row.max_delivery_attempts) : undefined,
    timeoutMs: Number(row.timeout_ms ?? 300_000),
    createdAt: row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
    startedAt: startedAt && startedAt.getTime() > 0 ? startedAt : undefined,
    suspendedAt: suspendedAt && suspendedAt.getTime() > 0 ? suspendedAt : undefined,
    completedAt: completedAt && completedAt.getTime() > 0 ? completedAt : undefined,
    ownerId: row.ownerId != null && row.ownerId !== '' ? String(row.ownerId) : undefined,
    leaseExpiresAt,
    expiresAt,
    metadata: parseJson(row.metadata),
  };
}

function escapeStr(val: string): string {
  return val.replace(/'/g, "''");
}

export class StoreBackgroundTasksLance extends BackgroundTasksStorage {
  override readonly supportsTaskExpiry = true;
  private client: Connection;
  #db: LanceDB;

  constructor(config: LanceDomainConfig) {
    super();
    const client = resolveLanceConfig(config);
    this.client = client;
    this.#db = new LanceDB({ client });
  }

  async init(): Promise<void> {
    await this.#db.createTable({
      tableName: TABLE_BACKGROUND_TASKS,
      schema: TABLE_SCHEMAS[TABLE_BACKGROUND_TASKS],
    });
    await this.#db.alterTable({
      tableName: TABLE_BACKGROUND_TASKS,
      schema: TABLE_SCHEMAS[TABLE_BACKGROUND_TASKS],
      ifNotExists: [
        'suspend_payload',
        'suspendedAt',
        'ownerId',
        'leaseExpiresAt',
        'expiresAt',
        'metadata',
        'delivery_attempts',
        'max_delivery_attempts',
      ],
    });
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.clearTable({ tableName: TABLE_BACKGROUND_TASKS });
  }

  async createTask(task: BackgroundTask): Promise<void> {
    const table = await this.client.openTable(TABLE_BACKGROUND_TASKS);
    await table.add([toRecord(task)], { mode: 'append' });
  }

  async updateTask(
    taskId: string,
    update: UpdateBackgroundTask,
    options?: UpdateBackgroundTaskOptions,
  ): Promise<boolean> {
    const values: Record<string, IntoSql> = {};
    if ('status' in update) values.status = update.status!;
    if ('result' in update) values.result = serializeJson(update.result) ?? null;
    if ('error' in update) values.error = serializeJson(update.error) ?? null;
    if ('suspendPayload' in update) values.suspend_payload = serializeJson(update.suspendPayload) ?? null;
    if ('retryCount' in update) values.retry_count = update.retryCount!;
    if ('deliveryAttempts' in update) values.delivery_attempts = update.deliveryAttempts ?? null;
    if ('maxDeliveryAttempts' in update) values.max_delivery_attempts = update.maxDeliveryAttempts ?? null;
    if ('startedAt' in update) values.startedAt = update.startedAt?.getTime() ?? 0;
    if ('suspendedAt' in update) values.suspendedAt = update.suspendedAt?.getTime() ?? 0;
    if ('completedAt' in update) values.completedAt = update.completedAt?.getTime() ?? 0;
    if ('ownerId' in update) values.ownerId = update.ownerId ?? null;
    if ('leaseExpiresAt' in update) values.leaseExpiresAt = update.leaseExpiresAt?.getTime() ?? null;
    if ('expiresAt' in update) values.expiresAt = update.expiresAt?.getTime() ?? null;
    if ('metadata' in update) values.metadata = serializeJson(update.metadata) ?? null;
    if (Object.keys(values).length === 0) return false;

    const conditions = [`id = '${escapeStr(taskId)}'`];
    if (options?.expectedStatus) conditions.push(`status = '${escapeStr(options.expectedStatus)}'`);
    if (options?.expectedOwnerId !== undefined) {
      conditions.push(
        options.expectedOwnerId === null ? 'ownerId IS NULL' : `ownerId = '${escapeStr(options.expectedOwnerId)}'`,
      );
    }
    if (options?.expectedLeaseExpiresAt !== undefined) {
      conditions.push(
        options.expectedLeaseExpiresAt === null
          ? 'leaseExpiresAt IS NULL'
          : `leaseExpiresAt = ${options.expectedLeaseExpiresAt.getTime()}`,
      );
    }
    if (options?.expectedSuspendedAt !== undefined) {
      // Unlike the lease, an unset `suspendedAt` is stored as 0 (see `toRecord`),
      // but rows from before that convention may hold NULL.
      conditions.push(
        options.expectedSuspendedAt === null
          ? '(suspendedAt IS NULL OR suspendedAt = 0)'
          : `suspendedAt = ${options.expectedSuspendedAt.getTime()}`,
      );
    }

    const table = await this.client.openTable(TABLE_BACKGROUND_TASKS);
    const result = await table.update({ where: conditions.join(' AND '), values });
    return result.rowsUpdated > 0;
  }

  async getTask(taskId: string): Promise<BackgroundTask | null> {
    try {
      const table = await this.client.openTable(TABLE_BACKGROUND_TASKS);
      const records = await table
        .query()
        .where(`id = '${escapeStr(taskId)}'`)
        .limit(1)
        .toArray();
      if (records.length === 0) return null;
      return fromRecord(records[0]);
    } catch {
      return null;
    }
  }

  async listTasks(filter: TaskFilter): Promise<TaskListResult> {
    try {
      const table = await this.client.openTable(TABLE_BACKGROUND_TASKS);
      const conditions: string[] = [];

      if (filter.status) {
        const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
        const inList = statuses.map(s => `'${escapeStr(s)}'`).join(', ');
        conditions.push(`status IN (${inList})`);
      }
      if (filter.agentId) conditions.push(`agent_id = '${escapeStr(filter.agentId)}'`);
      if (filter.threadId) conditions.push(`thread_id = '${escapeStr(filter.threadId)}'`);
      if (filter.resourceId) conditions.push(`resource_id = '${escapeStr(filter.resourceId)}'`);
      if (filter.runId) conditions.push(`run_id = '${escapeStr(filter.runId)}'`);
      if (filter.toolName) conditions.push(`tool_name = '${escapeStr(filter.toolName)}'`);
      if (filter.toolCallId) conditions.push(`tool_call_id = '${escapeStr(filter.toolCallId)}'`);

      let query = table.query();
      if (conditions.length > 0) {
        query = query.where(conditions.join(' AND '));
      }

      const records = await query.toArray();
      let tasks = records.map(fromRecord);

      if (filter.hasExpiresAt !== undefined) {
        tasks = tasks.filter(t => (t.expiresAt != null) === filter.hasExpiresAt);
      }

      // Date range filters — apply in-memory since Lance doesn't support timestamp comparisons well in WHERE
      const dateCol = filter.dateFilterBy ?? 'createdAt';
      if (filter.fromDate) {
        tasks = tasks.filter(t => {
          const val = t[dateCol];
          return val != null && val >= filter.fromDate!;
        });
      }
      if (filter.toDate) {
        tasks = tasks.filter(t => {
          const val = t[dateCol];
          return val != null && val < filter.toDate!;
        });
      }

      // Sort
      const orderBy = filter.orderBy ?? 'createdAt';
      const direction = filter.orderDirection ?? 'asc';
      tasks.sort((a, b) => {
        const aVal = a[orderBy]?.getTime() ?? 0;
        const bVal = b[orderBy]?.getTime() ?? 0;
        return direction === 'asc' ? aVal - bVal : bVal - aVal;
      });

      // Capture total before pagination
      const total = tasks.length;

      // Pagination
      if (filter.page != null && filter.perPage != null) {
        const start = filter.page * filter.perPage;
        tasks = tasks.slice(start, start + filter.perPage);
      } else if (filter.perPage != null) {
        tasks = tasks.slice(0, filter.perPage);
      }

      return { tasks, total };
    } catch {
      return { tasks: [], total: 0 };
    }
  }

  async deleteTask(taskId: string): Promise<void> {
    const table = await this.client.openTable(TABLE_BACKGROUND_TASKS);
    await table.delete(`id = '${escapeStr(taskId)}'`);
  }

  async deleteTasks(filter: TaskFilter): Promise<void> {
    const { tasks } = await this.listTasks(filter);
    if (tasks.length === 0) return;

    const table = await this.client.openTable(TABLE_BACKGROUND_TASKS);
    for (const task of tasks) {
      await table.delete(`id = '${escapeStr(task.id)}'`);
    }
  }

  async getRunningCount(): Promise<number> {
    const { total } = await this.listTasks({ status: 'running' });
    return total;
  }

  async getRunningCountByAgent(agentId: string): Promise<number> {
    const { total } = await this.listTasks({ status: 'running', agentId });
    return total;
  }
}
