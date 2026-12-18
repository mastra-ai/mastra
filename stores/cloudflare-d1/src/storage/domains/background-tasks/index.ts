import type {
  BackgroundTask,
  BackgroundTaskStatus,
  TaskFilter,
  TaskListResult,
  UpdateBackgroundTask,
  UpdateBackgroundTaskOptions,
} from '@mastra/core/background-tasks';
import { BackgroundTasksStorage, TABLE_BACKGROUND_TASKS, TABLE_SCHEMAS } from '@mastra/core/storage';
import { D1DB, resolveD1Config } from '../../db';
import type { D1DomainConfig } from '../../db';
import { createSqlBuilder } from '../../sql-builder';

/**
 * Serializes a JSON column value for D1.
 *
 * The column stores a JSON document for every value, not just objects: a bare
 * string or number written as-is was read back as a different type (`'42'`
 * became the number `42`). `rowToTask` parses any string it reads, so encoding
 * every defined value keeps that round-trip lossless.
 *
 * `undefined`/`null` map to a SQL `NULL` so a cleared column stays cleared
 * instead of becoming the JSON string `'undefined'`. See mastra-ai/mastra#31613.
 */
function serializeJson(v: unknown): any {
  if (v === undefined || v === null) return null;
  return JSON.stringify(v);
}

function rowToTask(row: Record<string, any>): BackgroundTask {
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
  return {
    id: row.id,
    status: row.status as BackgroundTaskStatus,
    toolName: row.tool_name,
    toolCallId: row.tool_call_id,
    args: parseJson(row.args) ?? {},
    agentId: row.agent_id,
    threadId: row.thread_id || undefined,
    resourceId: row.resource_id || undefined,
    runId: row.run_id ?? '',
    result: parseJson(row.result),
    error: parseJson(row.error),
    suspendPayload: parseJson(row.suspend_payload),
    retryCount: Number(row.retry_count ?? 0),
    maxRetries: Number(row.max_retries ?? 0),
    deliveryAttempts: row.delivery_attempts != null ? Number(row.delivery_attempts) : undefined,
    maxDeliveryAttempts: row.max_delivery_attempts != null ? Number(row.max_delivery_attempts) : undefined,
    timeoutMs: Number(row.timeout_ms ?? 300_000),
    createdAt: new Date(row.createdAt),
    startedAt: row.startedAt ? new Date(row.startedAt) : undefined,
    suspendedAt: row.suspendedAt ? new Date(row.suspendedAt) : undefined,
    completedAt: row.completedAt ? new Date(row.completedAt) : undefined,
    ownerId: row.ownerId || undefined,
    leaseExpiresAt: row.leaseExpiresAt ? new Date(row.leaseExpiresAt) : undefined,
    expiresAt: row.expiresAt ? new Date(row.expiresAt) : undefined,
    metadata: parseJson(row.metadata),
  };
}

export class BackgroundTasksStorageD1 extends BackgroundTasksStorage {
  override readonly supportsTaskExpiry = true;
  #db: D1DB;

  constructor(config: D1DomainConfig) {
    super();
    const resolved = resolveD1Config(config);
    this.#db = new D1DB(resolved);
  }

  async init(): Promise<void> {
    await this.#db.createTable({ tableName: TABLE_BACKGROUND_TASKS, schema: TABLE_SCHEMAS[TABLE_BACKGROUND_TASKS] });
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
    const fullTableName = this.#db.getTableName(TABLE_BACKGROUND_TASKS);
    const { sql, params } = createSqlBuilder()
      .insert(
        fullTableName,
        [
          'id',
          'tool_call_id',
          'tool_name',
          'agent_id',
          'thread_id',
          'resource_id',
          'run_id',
          'status',
          'args',
          'result',
          'error',
          'suspend_payload',
          'retry_count',
          'max_retries',
          'delivery_attempts',
          'max_delivery_attempts',
          'timeout_ms',
          'createdAt',
          'startedAt',
          'suspendedAt',
          'completedAt',
          'ownerId',
          'leaseExpiresAt',
          'expiresAt',
          'metadata',
        ],
        [
          task.id,
          task.toolCallId,
          task.toolName,
          task.agentId,
          task.threadId ?? null,
          task.resourceId ?? null,
          task.runId,
          task.status,
          serializeJson(task.args),
          serializeJson(task.result),
          serializeJson(task.error),
          serializeJson(task.suspendPayload),
          task.retryCount,
          task.maxRetries,
          task.deliveryAttempts ?? null,
          task.maxDeliveryAttempts ?? null,
          task.timeoutMs,
          task.createdAt.toISOString(),
          task.startedAt?.toISOString() ?? null,
          task.suspendedAt?.toISOString() ?? null,
          task.completedAt?.toISOString() ?? null,
          task.ownerId ?? null,
          task.leaseExpiresAt?.toISOString() ?? null,
          task.expiresAt?.toISOString() ?? null,
          serializeJson(task.metadata),
        ],
      )
      .build();
    await this.#db.executeQuery({ sql, params });
  }

  async updateTask(
    taskId: string,
    update: UpdateBackgroundTask,
    options?: UpdateBackgroundTaskOptions,
  ): Promise<boolean> {
    const sets: string[] = [];
    const params: any[] = [];
    if ('status' in update) {
      sets.push('status = ?');
      params.push(update.status);
    }
    if ('result' in update) {
      sets.push('result = ?');
      params.push(serializeJson(update.result));
    }
    if ('error' in update) {
      sets.push('error = ?');
      params.push(serializeJson(update.error));
    }
    if ('suspendPayload' in update) {
      sets.push('suspend_payload = ?');
      params.push(serializeJson(update.suspendPayload));
    }
    if ('retryCount' in update) {
      sets.push('retry_count = ?');
      params.push(update.retryCount);
    }
    if ('deliveryAttempts' in update) {
      sets.push('delivery_attempts = ?');
      params.push(update.deliveryAttempts ?? null);
    }
    if ('maxDeliveryAttempts' in update) {
      sets.push('max_delivery_attempts = ?');
      params.push(update.maxDeliveryAttempts ?? null);
    }
    if ('startedAt' in update) {
      sets.push('startedAt = ?');
      params.push(update.startedAt?.toISOString() ?? null);
    }
    if ('suspendedAt' in update) {
      sets.push('suspendedAt = ?');
      params.push(update.suspendedAt?.toISOString() ?? null);
    }
    if ('completedAt' in update) {
      sets.push('completedAt = ?');
      params.push(update.completedAt?.toISOString() ?? null);
    }
    if ('ownerId' in update) {
      sets.push('ownerId = ?');
      params.push(update.ownerId ?? null);
    }
    if ('leaseExpiresAt' in update) {
      sets.push('leaseExpiresAt = ?');
      params.push(update.leaseExpiresAt?.toISOString() ?? null);
    }
    if ('expiresAt' in update) {
      sets.push('expiresAt = ?');
      params.push(update.expiresAt?.toISOString() ?? null);
    }
    if ('metadata' in update) {
      sets.push('metadata = ?');
      params.push(serializeJson(update.metadata));
    }
    if (sets.length === 0) return false;
    params.push(taskId);
    let predicates = '';
    if (options?.expectedStatus) {
      predicates += ' AND status = ?';
      params.push(options.expectedStatus);
    }
    if (options?.expectedOwnerId !== undefined) {
      if (options.expectedOwnerId === null) {
        predicates += ' AND ownerId IS NULL';
      } else {
        predicates += ' AND ownerId = ?';
        params.push(options.expectedOwnerId);
      }
    }
    if (options?.expectedLeaseExpiresAt !== undefined) {
      if (options.expectedLeaseExpiresAt === null) {
        predicates += ' AND leaseExpiresAt IS NULL';
      } else {
        predicates += ' AND leaseExpiresAt = ?';
        params.push(options.expectedLeaseExpiresAt.toISOString());
      }
    }
    if (options?.expectedSuspendedAt !== undefined) {
      if (options.expectedSuspendedAt === null) {
        predicates += ' AND suspendedAt IS NULL';
      } else {
        predicates += ' AND suspendedAt = ?';
        params.push(options.expectedSuspendedAt.toISOString());
      }
    }
    const fullTableName = this.#db.getTableName(TABLE_BACKGROUND_TASKS);
    const result = await this.#db.executeQuery({
      sql: `UPDATE ${fullTableName} SET ${sets.join(', ')} WHERE id = ?${predicates} RETURNING id`,
      params,
    });
    return Array.isArray(result) && result.length > 0;
  }
  async getTask(taskId: string): Promise<BackgroundTask | null> {
    const fullTableName = this.#db.getTableName(TABLE_BACKGROUND_TASKS);
    const { sql, params } = createSqlBuilder().select('*').from(fullTableName).where('id = ?', taskId).build();
    const row = await this.#db.executeQuery({ sql, params, first: true });
    return row ? rowToTask(row as Record<string, any>) : null;
  }

  async listTasks(filter: TaskFilter): Promise<TaskListResult> {
    const fullTableName = this.#db.getTableName(TABLE_BACKGROUND_TASKS);
    let builder = createSqlBuilder().select('*').from(fullTableName);
    let countBuilder = createSqlBuilder().count().from(fullTableName);
    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      builder = builder.where(`status IN (${statuses.map(() => '?').join(',')})`, ...statuses);
      countBuilder = countBuilder.where(`status IN (${statuses.map(() => '?').join(',')})`, ...statuses);
    }
    if (filter.agentId) {
      builder = builder.whereAnd('agent_id = ?', filter.agentId);
      countBuilder = countBuilder.whereAnd('agent_id = ?', filter.agentId);
    }
    if (filter.threadId) {
      builder = builder.whereAnd('thread_id = ?', filter.threadId);
      countBuilder = countBuilder.whereAnd('thread_id = ?', filter.threadId);
    }
    if (filter.runId) {
      builder = builder.whereAnd('run_id = ?', filter.runId);
      countBuilder = countBuilder.whereAnd('run_id = ?', filter.runId);
    }
    if (filter.toolName) {
      builder = builder.whereAnd('tool_name = ?', filter.toolName);
      countBuilder = countBuilder.whereAnd('tool_name = ?', filter.toolName);
    }
    if (filter.toolCallId) {
      builder = builder.whereAnd('tool_call_id = ?', filter.toolCallId);
      countBuilder = countBuilder.whereAnd('tool_call_id = ?', filter.toolCallId);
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
      const clause = filter.hasExpiresAt ? 'expiresAt IS NOT NULL' : 'expiresAt IS NULL';
      builder = builder.whereAnd(clause);
      countBuilder = countBuilder.whereAnd(clause);
    }
    if (filter.fromDate) {
      builder = builder.whereAnd(`${dateCol} >= ?`, filter.fromDate.toISOString());
      countBuilder = countBuilder.whereAnd(`${dateCol} >= ?`, filter.fromDate.toISOString());
    }
    if (filter.toDate) {
      builder = builder.whereAnd(`${dateCol} < ?`, filter.toDate.toISOString());
      countBuilder = countBuilder.whereAnd(`${dateCol} < ?`, filter.toDate.toISOString());
    }

    // Count total matching rows (before pagination)
    const { sql: countSql, params: countParams } = countBuilder.build();
    const countRow = await this.#db.executeQuery({ sql: countSql, params: countParams, first: true });
    const total = Number((countRow as any)?.count ?? 0);

    const orderCol =
      filter.orderBy === 'startedAt'
        ? 'startedAt'
        : filter.orderBy === 'suspendedAt'
          ? 'suspendedAt'
          : filter.orderBy === 'completedAt'
            ? 'completedAt'
            : 'createdAt';
    builder = builder.orderBy(orderCol, filter.orderDirection === 'desc' ? 'DESC' : 'ASC');
    if (filter.perPage != null) {
      builder = builder.limit(filter.perPage);
      if (filter.page != null) {
        builder = builder.offset(filter.page * filter.perPage);
      }
    }

    const { sql, params } = builder.build();
    const rows = await this.#db.executeQuery({ sql, params });
    return { tasks: (rows as Record<string, any>[]).map(rowToTask), total };
  }

  async deleteTask(taskId: string): Promise<void> {
    const fullTableName = this.#db.getTableName(TABLE_BACKGROUND_TASKS);
    await this.#db.executeQuery({ sql: `DELETE FROM ${fullTableName} WHERE id = ?`, params: [taskId] });
  }

  async deleteTasks(filter: TaskFilter): Promise<void> {
    const conditions: string[] = [];
    const params: any[] = [];
    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      conditions.push(`status IN (${statuses.map(() => '?').join(',')})`);
      params.push(...statuses);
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
      conditions.push(filter.hasExpiresAt ? 'expiresAt IS NOT NULL' : 'expiresAt IS NULL');
    }
    if (filter.fromDate) {
      conditions.push(`${dateCol} >= ?`);
      params.push(filter.fromDate.toISOString());
    }
    if (filter.toDate) {
      conditions.push(`${dateCol} < ?`);
      params.push(filter.toDate.toISOString());
    }
    if (filter.agentId) {
      conditions.push('agent_id = ?');
      params.push(filter.agentId);
    }
    if (filter.runId) {
      conditions.push('run_id = ?');
      params.push(filter.runId);
    }
    if (filter.toolCallId) {
      conditions.push('tool_call_id = ?');
      params.push(filter.toolCallId);
    }
    if (conditions.length === 0) return;
    const fullTableName = this.#db.getTableName(TABLE_BACKGROUND_TASKS);
    await this.#db.executeQuery({
      sql: `DELETE FROM ${fullTableName} WHERE ${conditions.join(' AND ')}`,
      params,
    });
  }

  async getRunningCount(): Promise<number> {
    const fullTableName = this.#db.getTableName(TABLE_BACKGROUND_TASKS);
    const row = await this.#db.executeQuery({
      sql: `SELECT COUNT(*) as count FROM ${fullTableName} WHERE status = 'running'`,
      params: [],
      first: true,
    });
    return Number((row as any)?.count ?? 0);
  }

  async getRunningCountByAgent(agentId: string): Promise<number> {
    const fullTableName = this.#db.getTableName(TABLE_BACKGROUND_TASKS);
    const row = await this.#db.executeQuery({
      sql: `SELECT COUNT(*) as count FROM ${fullTableName} WHERE status = 'running' AND agent_id = ?`,
      params: [agentId],
      first: true,
    });
    return Number((row as any)?.count ?? 0);
  }
}
