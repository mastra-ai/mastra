import type {
  BackgroundTask,
  BackgroundTaskStatus,
  TaskFilter,
  TaskListResult,
  UpdateBackgroundTask,
  UpdateBackgroundTaskOptions,
} from '@mastra/core/background-tasks';
import { BackgroundTasksStorage, TABLE_BACKGROUND_TASKS, TABLE_SCHEMAS } from '@mastra/core/storage';
import type { PruneOptions, PruneResult, RetentionTablesDescriptor, TableRetentionPolicy } from '@mastra/core/storage';
import { LibSQLDB, resolveClient } from '../../db';
import type { LibSQLDomainConfig } from '../../db';
import type { SqliteClient as Client, SqliteInValue as InValue } from '../../db/client';
import { buildSelectColumns } from '../../db/utils';
import { withClientWriteLock } from '../../db/write-lock';
import { runPrune, resolveTargets } from '../../retention';

function serializeJson(v: unknown): InValue {
  if (v === undefined) return null;

  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(v);
  } catch (error) {
    throw new Error('Failed to serialize background task value as JSON', { cause: error });
  }
  if (serialized === undefined) {
    throw new Error('Failed to serialize background task value as JSON');
  }
  return serialized;
}

function parseJson(val: unknown): any {
  if (val == null) return undefined;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val);
    } catch {
      return val;
    }
  }
  return val;
}

function rowToTask(row: Record<string, any>): BackgroundTask {
  return {
    id: String(row.id),
    status: String(row.status) as BackgroundTaskStatus,
    toolName: String(row.tool_name),
    toolCallId: String(row.tool_call_id),
    args: parseJson(row.args) ?? {},
    agentId: String(row.agent_id),
    threadId: row.thread_id != null ? String(row.thread_id) : undefined,
    resourceId: row.resource_id != null ? String(row.resource_id) : undefined,
    runId: String(row.run_id),
    result: parseJson(row.result),
    error: parseJson(row.error),
    suspendPayload: parseJson(row.suspend_payload),
    retryCount: Number(row.retry_count),
    maxRetries: Number(row.max_retries),
    deliveryAttempts: row.delivery_attempts != null ? Number(row.delivery_attempts) : undefined,
    maxDeliveryAttempts: row.max_delivery_attempts != null ? Number(row.max_delivery_attempts) : undefined,
    timeoutMs: Number(row.timeout_ms),
    createdAt: new Date(String(row.createdAt)),
    startedAt: row.startedAt ? new Date(String(row.startedAt)) : undefined,
    suspendedAt: row.suspendedAt ? new Date(String(row.suspendedAt)) : undefined,
    completedAt: row.completedAt ? new Date(String(row.completedAt)) : undefined,
    ownerId: row.ownerId != null ? String(row.ownerId) : undefined,
    leaseExpiresAt: row.leaseExpiresAt ? new Date(String(row.leaseExpiresAt)) : undefined,
    expiresAt: row.expiresAt ? new Date(String(row.expiresAt)) : undefined,
    metadata: parseJson(row.metadata),
  };
}

export class BackgroundTasksLibSQL extends BackgroundTasksStorage {
  override readonly supportsTaskExpiry = true;
  /**
   * Completed/failed task records accumulate. Anchored on `completedAt`, which
   * is NULL while a task is in-flight (pending/running/suspended) — so `completedAt
   * < cutoff` never prunes a live task, no explicit status filter needed.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    backgroundTasks: { table: TABLE_BACKGROUND_TASKS, column: 'completedAt', indexed: true },
  };

  #db: LibSQLDB;
  #client: Client;

  constructor(config: LibSQLDomainConfig) {
    super();
    const client = resolveClient(config);
    this.#client = client;
    this.#db = new LibSQLDB({
      client,
      maxRetries: config.maxRetries,
      initialBackoffMs: config.initialBackoffMs,
      getLogger: () => this.logger,
    });
  }

  async init(): Promise<void> {
    await this.#db.createTable({
      tableName: TABLE_BACKGROUND_TASKS,
      schema: TABLE_SCHEMAS[TABLE_BACKGROUND_TASKS],
    });
    // Backfill columns added after the initial schema shipped.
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
    await this.#db.deleteData({ tableName: TABLE_BACKGROUND_TASKS });
  }

  /** Delete completed tasks older than the `backgroundTasks` policy's `maxAge`, batched. */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const targets = resolveTargets({
      policies,
      descriptor: BackgroundTasksLibSQL.retentionTables,
      order: ['backgroundTasks'],
    });
    return runPrune({ db: this.#db, domain: 'backgroundTasks', targets, options, logger: this.logger });
  }

  async createTask(task: BackgroundTask): Promise<void> {
    // Note: don't JSON.stringify jsonb fields — LibSQLDB.insert handles that via schema
    await this.#db.insert({
      tableName: TABLE_BACKGROUND_TASKS,
      record: {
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
      },
    });
  }

  async updateTask(
    taskId: string,
    update: UpdateBackgroundTask,
    options?: UpdateBackgroundTaskOptions,
  ): Promise<boolean> {
    const setClauses: string[] = [];
    const params: InValue[] = [];

    if ('status' in update) {
      setClauses.push('status = ?');
      params.push(update.status as string);
    }
    if ('result' in update) {
      setClauses.push('result = jsonb(?)');
      params.push(serializeJson(update.result));
    }
    if ('error' in update) {
      setClauses.push('error = jsonb(?)');
      params.push(serializeJson(update.error));
    }
    if ('suspendPayload' in update) {
      setClauses.push('suspend_payload = jsonb(?)');
      params.push(serializeJson(update.suspendPayload));
    }
    if ('retryCount' in update) {
      setClauses.push('retry_count = ?');
      params.push(update.retryCount as number);
    }
    if ('deliveryAttempts' in update) {
      setClauses.push('delivery_attempts = ?');
      params.push(update.deliveryAttempts ?? null);
    }
    if ('maxDeliveryAttempts' in update) {
      setClauses.push('max_delivery_attempts = ?');
      params.push(update.maxDeliveryAttempts ?? null);
    }
    if ('startedAt' in update) {
      setClauses.push('startedAt = ?');
      params.push(update.startedAt?.toISOString() ?? null);
    }
    if ('suspendedAt' in update) {
      setClauses.push('suspendedAt = ?');
      params.push(update.suspendedAt?.toISOString() ?? null);
    }
    if ('completedAt' in update) {
      setClauses.push('completedAt = ?');
      params.push(update.completedAt?.toISOString() ?? null);
    }
    if ('ownerId' in update) {
      setClauses.push('ownerId = ?');
      params.push(update.ownerId ?? null);
    }
    if ('leaseExpiresAt' in update) {
      setClauses.push('leaseExpiresAt = ?');
      params.push(update.leaseExpiresAt?.toISOString() ?? null);
    }
    if ('expiresAt' in update) {
      setClauses.push('expiresAt = ?');
      params.push(update.expiresAt?.toISOString() ?? null);
    }
    if ('metadata' in update) {
      setClauses.push('metadata = jsonb(?)');
      params.push(serializeJson(update.metadata));
    }

    if (setClauses.length === 0) return false;

    params.push(taskId);
    let where = 'id = ?';
    if (options?.expectedStatus) {
      where += ' AND status = ?';
      params.push(options.expectedStatus);
    }
    if (options?.expectedOwnerId !== undefined) {
      if (options.expectedOwnerId === null) {
        where += ' AND ownerId IS NULL';
      } else {
        where += ' AND ownerId = ?';
        params.push(options.expectedOwnerId);
      }
    }
    if (options?.expectedLeaseExpiresAt !== undefined) {
      if (options.expectedLeaseExpiresAt === null) {
        where += ' AND leaseExpiresAt IS NULL';
      } else {
        where += ' AND leaseExpiresAt = ?';
        params.push(options.expectedLeaseExpiresAt.toISOString());
      }
    }
    if (options?.expectedSuspendedAt !== undefined) {
      if (options.expectedSuspendedAt === null) {
        where += ' AND suspendedAt IS NULL';
      } else {
        where += ' AND suspendedAt = ?';
        params.push(options.expectedSuspendedAt.toISOString());
      }
    }
    const result = await withClientWriteLock(this.#client, () =>
      this.#client.execute({
        sql: `UPDATE ${TABLE_BACKGROUND_TASKS} SET ${setClauses.join(', ')} WHERE ${where}`,
        args: params,
      }),
    );
    return result.rowsAffected > 0;
  }

  async getTask(taskId: string): Promise<BackgroundTask | null> {
    const result = await this.#client.execute({
      sql: `SELECT ${buildSelectColumns(TABLE_BACKGROUND_TASKS)} FROM ${TABLE_BACKGROUND_TASKS} WHERE id = ?`,
      args: [taskId],
    });
    const row = result.rows[0];
    return row ? rowToTask(row as Record<string, any>) : null;
  }

  async listTasks(filter: TaskFilter): Promise<TaskListResult> {
    const conditions: string[] = [];
    const params: InValue[] = [];

    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      conditions.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    if (filter.agentId) {
      conditions.push('agent_id = ?');
      params.push(filter.agentId);
    }
    if (filter.threadId) {
      conditions.push('thread_id = ?');
      params.push(filter.threadId);
    }
    if (filter.runId) {
      conditions.push('run_id = ?');
      params.push(filter.runId);
    }
    if (filter.resourceId) {
      conditions.push('resource_id = ?');
      params.push(filter.resourceId);
    }
    if (filter.toolName) {
      conditions.push('tool_name = ?');
      params.push(filter.toolName);
    }
    if (filter.toolCallId) {
      conditions.push('tool_call_id = ?');
      params.push(filter.toolCallId);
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

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // Count total matching rows (before pagination)
    const countResult = await this.#client.execute({
      sql: `SELECT COUNT(*) as count FROM ${TABLE_BACKGROUND_TASKS} ${where}`,
      args: [...params],
    });
    const total = Number(countResult.rows[0]?.count ?? 0);

    const orderCol =
      filter.orderBy === 'startedAt'
        ? 'startedAt'
        : filter.orderBy === 'suspendedAt'
          ? 'suspendedAt'
          : filter.orderBy === 'completedAt'
            ? 'completedAt'
            : 'createdAt';
    const direction = filter.orderDirection === 'desc' ? 'DESC' : 'ASC';

    let sql = `SELECT ${buildSelectColumns(TABLE_BACKGROUND_TASKS)} FROM ${TABLE_BACKGROUND_TASKS} ${where} ORDER BY ${orderCol} ${direction}`;

    if (filter.perPage != null) {
      sql += ' LIMIT ?';
      params.push(filter.perPage);
      if (filter.page != null) {
        sql += ' OFFSET ?';
        params.push(filter.page * filter.perPage);
      }
    }

    const result = await this.#client.execute({ sql, args: params });
    return { tasks: result.rows.map(row => rowToTask(row as Record<string, any>)), total };
  }

  async deleteTask(taskId: string): Promise<void> {
    await withClientWriteLock(this.#client, () =>
      this.#client.execute({
        sql: `DELETE FROM ${TABLE_BACKGROUND_TASKS} WHERE id = ?`,
        args: [taskId],
      }),
    );
  }

  async deleteTasks(filter: TaskFilter): Promise<void> {
    const conditions: string[] = [];
    const params: InValue[] = [];

    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      conditions.push(`status IN (${statuses.map(() => '?').join(', ')})`);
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

    if (conditions.length === 0) return; // Safety: don't delete everything

    await withClientWriteLock(this.#client, () =>
      this.#client.execute({
        sql: `DELETE FROM ${TABLE_BACKGROUND_TASKS} WHERE ${conditions.join(' AND ')}`,
        args: params,
      }),
    );
  }

  async getRunningCount(): Promise<number> {
    const result = await this.#client.execute({
      sql: `SELECT COUNT(*) as count FROM ${TABLE_BACKGROUND_TASKS} WHERE status = 'running'`,
      args: [],
    });
    return Number(result.rows[0]?.count ?? 0);
  }

  async getRunningCountByAgent(agentId: string): Promise<number> {
    const result = await this.#client.execute({
      sql: `SELECT COUNT(*) as count FROM ${TABLE_BACKGROUND_TASKS} WHERE status = 'running' AND agent_id = ?`,
      args: [agentId],
    });
    return Number(result.rows[0]?.count ?? 0);
  }
}
