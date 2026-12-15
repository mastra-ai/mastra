import type {
  BackgroundTask,
  BackgroundTaskStatus,
  TaskFilter,
  TaskListResult,
  UpdateBackgroundTask,
  UpdateBackgroundTaskOptions,
} from '@mastra/core/background-tasks';
import type {
  CreateIndexOptions,
  TABLE_NAMES,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
} from '@mastra/core/storage';
import { BackgroundTasksStorage, TABLE_BACKGROUND_TASKS, TABLE_SCHEMAS } from '@mastra/core/storage';
import { schemaNamePrefix } from '../../../shared/schema-name';
import { PgDB, resolvePgConfig, generateTableSQL, generateIndexSQL } from '../../db';
import type { PgDomainConfig } from '../../db';
import { normalizeDefaultIndexNames } from '../../db/constraint-utils';
import { toPgJson } from '../../db/sanitize-json';
import { runPrune, resolveTargets } from '../../retention';

function getSchemaName(schema?: string) {
  return schema ? `"${schema}"` : '"public"';
}

function getTableName(schemaName?: string) {
  const quoted = `"${TABLE_BACKGROUND_TASKS}"`;
  return schemaName ? `${schemaName}.${quoted}` : quoted;
}

/**
 * Encode a JSON column value for the insert path.
 *
 * `#db.insert` runs every jsonb column through `toPgJson` (i.e. `JSON.stringify`)
 * once more, so the value handed to it must already be one level in: strings are
 * JSON-stringified here, while objects, numbers and booleans are passed through
 * for `prepareValuesForInsert` to stringify. `null`/`undefined` become SQL NULL,
 * which the reader maps back to `undefined`.
 *
 * Strings need that extra level because the reader (`parseJson`) applies
 * `JSON.parse` to any string it reads back. A plain string survives its failed
 * parse, but a JSON-looking string such as `'42'` or `'{"a":1}'` would otherwise
 * be silently converted to a number or an object.
 */
function serializeJsonForInsert(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  return typeof v === 'string' ? JSON.stringify(v) : v;
}

/**
 * Encode a JSON column value for a raw `UPDATE ... SET` parameter.
 *
 * Nothing re-encodes parameters on this path, so the value is fully encoded
 * here — with the same extra level for strings that `serializeJsonForInsert`
 * gets from the insert path, keeping both writers compatible.
 */
function serializeJsonForUpdate(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  return toPgJson(typeof v === 'string' ? JSON.stringify(v) : v);
}

function parseJson(v: unknown): any {
  if (typeof v === 'string') {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  return v ?? undefined;
}

/** Convert a DB row (snake_case) to a BackgroundTask object (camelCase). */
function rowToTask(row: Record<string, any>): BackgroundTask {
  const createdAt = row.createdAtZ || row.createdAt;
  const startedAt = row.startedAtZ || row.startedAt;
  const suspendedAt = row.suspendedAtZ || row.suspendedAt;
  const completedAt = row.completedAtZ || row.completedAt;
  const leaseExpiresAt = row.leaseExpiresAtZ || row.leaseExpiresAt;
  // `expiresAtZ` is added with `DEFAULT NOW()` like every Z twin, so rows that
  // predate the column carry a value there. The nullable naive column is the
  // source of truth for whether the row has an expiry at all.
  const expiresAt = row.expiresAt != null ? row.expiresAtZ || row.expiresAt : undefined;
  return {
    id: row.id,
    status: row.status as BackgroundTaskStatus,
    toolName: row.tool_name,
    toolCallId: row.tool_call_id,
    args: parseJson(row.args),
    agentId: row.agent_id,
    threadId: row.thread_id ?? undefined,
    resourceId: row.resource_id ?? undefined,
    runId: row.run_id,
    result: parseJson(row.result),
    error: parseJson(row.error),
    suspendPayload: parseJson(row.suspend_payload),
    retryCount: Number(row.retry_count),
    maxRetries: Number(row.max_retries),
    deliveryAttempts: row.delivery_attempts == null ? undefined : Number(row.delivery_attempts),
    maxDeliveryAttempts: row.max_delivery_attempts == null ? undefined : Number(row.max_delivery_attempts),
    timeoutMs: Number(row.timeout_ms),
    createdAt: createdAt instanceof Date ? createdAt : new Date(createdAt),
    startedAt: startedAt ? (startedAt instanceof Date ? startedAt : new Date(startedAt)) : undefined,
    suspendedAt: suspendedAt ? (suspendedAt instanceof Date ? suspendedAt : new Date(suspendedAt)) : undefined,
    completedAt: completedAt ? (completedAt instanceof Date ? completedAt : new Date(completedAt)) : undefined,
    ownerId: row.ownerId ?? undefined,
    // Read the timezone-aware mirror like every other timestamp on this row:
    // the naive `leaseExpiresAt` column is round-tripped through the driver's
    // process-local timezone, which would make the lease fence miss.
    leaseExpiresAt: leaseExpiresAt
      ? leaseExpiresAt instanceof Date
        ? leaseExpiresAt
        : new Date(leaseExpiresAt)
      : undefined,
    expiresAt: expiresAt ? (expiresAt instanceof Date ? expiresAt : new Date(expiresAt)) : undefined,
    metadata: parseJson(row.metadata),
  };
}

export class BackgroundTasksPG extends BackgroundTasksStorage {
  override readonly supportsTaskExpiry = true;
  #db: PgDB;
  #schema: string;
  #skipDefaultIndexes?: boolean;
  #indexes?: CreateIndexOptions[];

  static readonly MANAGED_TABLES = [TABLE_BACKGROUND_TASKS] as const;

  /**
   * Completed background tasks accumulate as dead weight. Anchored on the
   * timezone-aware `completedAtZ` mirror column: NULL (in-flight) rows are
   * excluded automatically since `completedAtZ < cutoff` is false for NULL.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    backgroundTasks: { table: TABLE_BACKGROUND_TASKS, column: 'completedAtZ', indexed: true },
  };

  constructor(config: PgDomainConfig) {
    super();
    const { client, readClient, schemaName, skipDefaultIndexes, indexes } = resolvePgConfig(config);
    this.#db = new PgDB({ client, readClient, schemaName, skipDefaultIndexes });
    this.#schema = schemaName || 'public';
    this.#skipDefaultIndexes = skipDefaultIndexes;
    this.#indexes = indexes?.filter(idx => (BackgroundTasksPG.MANAGED_TABLES as readonly string[]).includes(idx.table));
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
    await this.createDefaultIndexes();
    await this.createCustomIndexes();
  }

  /**
   * Lazily ensures a btree index exists on each configured policy's retention
   * anchor column so age-based `prune()` deletes stay fast on large tables.
   * Called from the prune path (not init) so only deployments that configure
   * retention pay the index's write/disk overhead. Best-effort: failures are
   * logged and pruning proceeds (correct, just slower).
   * Created even with `skipDefaultIndexes` — retention is an explicit opt-in,
   * so its supporting index is not part of the default index set.
   */
  private async ensureRetentionIndexes(policies: Record<string, TableRetentionPolicy>): Promise<void> {
    const prefix = this.#schema !== 'public' ? `${schemaNamePrefix(this.#schema)}_` : '';
    for (const [key, entry] of Object.entries(BackgroundTasksPG.retentionTables)) {
      if (!entry.indexed || !policies[key]) continue;
      try {
        await this.#db.ensureIndex({
          indexName: `${prefix}mastra_${key}_retention_idx`,
          tableName: entry.table as TABLE_NAMES,
          column: entry.column,
        });
      } catch (error) {
        this.logger?.warn?.(`Failed to create retention index for ${entry.table}:`, error);
      }
    }
  }

  /** Delete completed tasks older than the `backgroundTasks` policy's `maxAge`, batched. */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    await this.ensureRetentionIndexes(policies);
    const targets = resolveTargets({
      policies,
      descriptor: BackgroundTasksPG.retentionTables,
      order: ['backgroundTasks'],
    });
    return runPrune({ db: this.#db, domain: 'backgroundTasks', targets, options });
  }

  static getDefaultIndexDefs(schemaPrefix: string): CreateIndexOptions[] {
    return normalizeDefaultIndexNames([
      {
        name: `${schemaPrefix}mastra_bg_tasks_status_created_at_idx`,
        table: TABLE_BACKGROUND_TASKS,
        columns: ['status', 'createdAt'],
      },
      {
        name: `${schemaPrefix}mastra_bg_tasks_agent_status_idx`,
        table: TABLE_BACKGROUND_TASKS,
        columns: ['agent_id', 'status'],
      },
      {
        name: `${schemaPrefix}mastra_bg_tasks_thread_idx`,
        table: TABLE_BACKGROUND_TASKS,
        columns: ['thread_id', 'createdAt'],
      },
      {
        name: `${schemaPrefix}mastra_bg_tasks_tool_call_idx`,
        table: TABLE_BACKGROUND_TASKS,
        columns: ['tool_call_id'],
      },
    ]);
  }

  static getExportDDL(schemaName?: string): string[] {
    const statements: string[] = [];
    const parsedSchema = schemaName ? schemaNamePrefix(schemaName) : '';
    const schemaPrefix = parsedSchema && parsedSchema !== 'public' ? `${parsedSchema}_` : '';

    statements.push(
      generateTableSQL({
        tableName: TABLE_BACKGROUND_TASKS,
        schema: TABLE_SCHEMAS[TABLE_BACKGROUND_TASKS],
        schemaName,
        includeAllConstraints: true,
      }),
    );

    for (const idx of BackgroundTasksPG.getDefaultIndexDefs(schemaPrefix)) {
      statements.push(generateIndexSQL(idx, schemaName));
    }

    return statements;
  }

  getDefaultIndexDefinitions(): CreateIndexOptions[] {
    const schemaPrefix = this.#schema !== 'public' ? `${schemaNamePrefix(this.#schema)}_` : '';
    return BackgroundTasksPG.getDefaultIndexDefs(schemaPrefix);
  }

  async createDefaultIndexes(): Promise<void> {
    if (this.#skipDefaultIndexes) return;
    for (const indexDef of this.getDefaultIndexDefinitions()) {
      try {
        await this.#db.createIndex(indexDef);
      } catch (error) {
        this.logger?.warn?.(`Failed to create index ${indexDef.name}:`, error);
      }
    }
  }

  async createCustomIndexes(): Promise<void> {
    if (!this.#indexes || this.#indexes.length === 0) return;
    for (const indexDef of this.#indexes) {
      try {
        await this.#db.createIndex(indexDef);
      } catch (error) {
        this.logger?.warn?.(`Failed to create custom index ${indexDef.name}:`, error);
      }
    }
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.clearTable({ tableName: TABLE_BACKGROUND_TASKS });
  }

  async createTask(task: BackgroundTask): Promise<void> {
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
        args: serializeJsonForInsert(task.args),
        result: serializeJsonForInsert(task.result),
        error: serializeJsonForInsert(task.error),
        suspend_payload: serializeJsonForInsert(task.suspendPayload),
        retry_count: task.retryCount,
        max_retries: task.maxRetries,
        delivery_attempts: task.deliveryAttempts ?? null,
        max_delivery_attempts: task.maxDeliveryAttempts ?? null,
        timeout_ms: task.timeoutMs,
        createdAt: task.createdAt.toISOString(),
        createdAtZ: task.createdAt.toISOString(),
        startedAt: task.startedAt?.toISOString() ?? null,
        startedAtZ: task.startedAt?.toISOString() ?? null,
        suspendedAt: task.suspendedAt?.toISOString() ?? null,
        suspendedAtZ: task.suspendedAt?.toISOString() ?? null,
        completedAt: task.completedAt?.toISOString() ?? null,
        completedAtZ: task.completedAt?.toISOString() ?? null,
        ownerId: task.ownerId ?? null,
        leaseExpiresAt: task.leaseExpiresAt?.toISOString() ?? null,
        leaseExpiresAtZ: task.leaseExpiresAt?.toISOString() ?? null,
        expiresAt: task.expiresAt?.toISOString() ?? null,
        expiresAtZ: task.expiresAt?.toISOString() ?? null,
        metadata: serializeJsonForInsert(task.metadata),
      },
    });
  }

  async updateTask(
    taskId: string,
    update: UpdateBackgroundTask,
    options?: UpdateBackgroundTaskOptions,
  ): Promise<boolean> {
    const setClauses: string[] = [];
    const params: any[] = [];
    let paramIdx = 1;

    if ('status' in update) {
      setClauses.push(`"status" = $${paramIdx++}`);
      params.push(update.status);
    }
    if ('result' in update) {
      setClauses.push(`"result" = $${paramIdx++}`);
      params.push(serializeJsonForUpdate(update.result));
    }
    if ('error' in update) {
      setClauses.push(`"error" = $${paramIdx++}`);
      params.push(serializeJsonForUpdate(update.error));
    }
    if ('suspendPayload' in update) {
      setClauses.push(`"suspend_payload" = $${paramIdx++}`);
      params.push(serializeJsonForUpdate(update.suspendPayload));
    }
    if ('retryCount' in update) {
      setClauses.push(`"retry_count" = $${paramIdx++}`);
      params.push(update.retryCount);
    }
    if ('deliveryAttempts' in update) {
      setClauses.push(`"delivery_attempts" = $${paramIdx++}`);
      params.push(update.deliveryAttempts ?? null);
    }
    if ('maxDeliveryAttempts' in update) {
      setClauses.push(`"max_delivery_attempts" = $${paramIdx++}`);
      params.push(update.maxDeliveryAttempts ?? null);
    }
    if ('startedAt' in update) {
      setClauses.push(`"startedAt" = $${paramIdx++}`);
      setClauses.push(`"startedAtZ" = $${paramIdx++}`);
      const val = update.startedAt?.toISOString() ?? null;
      params.push(val, val);
    }
    if ('suspendedAt' in update) {
      setClauses.push(`"suspendedAt" = $${paramIdx++}`);
      setClauses.push(`"suspendedAtZ" = $${paramIdx++}`);
      const val = update.suspendedAt?.toISOString() ?? null;
      params.push(val, val);
    }
    if ('completedAt' in update) {
      setClauses.push(`"completedAt" = $${paramIdx++}`);
      setClauses.push(`"completedAtZ" = $${paramIdx++}`);
      const val = update.completedAt?.toISOString() ?? null;
      params.push(val, val);
    }
    if ('ownerId' in update) {
      setClauses.push(`"ownerId" = $${paramIdx++}`);
      params.push(update.ownerId ?? null);
    }
    if ('leaseExpiresAt' in update) {
      setClauses.push(`"leaseExpiresAt" = $${paramIdx++}`);
      setClauses.push(`"leaseExpiresAtZ" = $${paramIdx++}`);
      const val = update.leaseExpiresAt?.toISOString() ?? null;
      params.push(val, val);
    }
    if ('expiresAt' in update) {
      setClauses.push(`"expiresAt" = $${paramIdx++}`);
      setClauses.push(`"expiresAtZ" = $${paramIdx++}`);
      const val = update.expiresAt?.toISOString() ?? null;
      params.push(val, val);
    }
    if ('metadata' in update) {
      setClauses.push(`"metadata" = $${paramIdx++}`);
      params.push(serializeJsonForUpdate(update.metadata));
    }

    if (setClauses.length === 0) return false;

    const table = getTableName(getSchemaName(this.#schema));
    params.push(taskId);
    let where = `"id" = $${paramIdx++}`;
    if (options?.expectedStatus) {
      where += ` AND "status" = $${paramIdx++}`;
      params.push(options.expectedStatus);
    }
    if (options?.expectedOwnerId !== undefined) {
      if (options.expectedOwnerId === null) {
        where += ` AND "ownerId" IS NULL`;
      } else {
        where += ` AND "ownerId" = $${paramIdx++}`;
        params.push(options.expectedOwnerId);
      }
    }
    if (options?.expectedLeaseExpiresAt !== undefined) {
      // Fence on the timezone-aware column, matching the read in `rowToTask`:
      // the naive column would be re-parsed in the process-local timezone and
      // never compare equal, silently blocking stale-task recovery.
      if (options.expectedLeaseExpiresAt === null) {
        where += ` AND "leaseExpiresAtZ" IS NULL`;
      } else {
        where += ` AND "leaseExpiresAtZ" = $${paramIdx++}`;
        params.push(options.expectedLeaseExpiresAt.toISOString());
      }
    }
    if (options?.expectedSuspendedAt !== undefined) {
      // Timezone-aware column, for the same reason as the lease fence above.
      if (options.expectedSuspendedAt === null) {
        where += ` AND "suspendedAtZ" IS NULL`;
      } else {
        where += ` AND "suspendedAtZ" = $${paramIdx++}`;
        params.push(options.expectedSuspendedAt.toISOString());
      }
    }
    const result = await this.#db.client.query(`UPDATE ${table} SET ${setClauses.join(', ')} WHERE ${where}`, params);
    return (result.rowCount ?? 0) > 0;
  }

  async getTask(taskId: string): Promise<BackgroundTask | null> {
    const table = getTableName(getSchemaName(this.#schema));
    const row = await this.#db.client.oneOrNone(`SELECT * FROM ${table} WHERE "id" = $1`, [taskId]);
    return row ? rowToTask(row) : null;
  }

  async listTasks(filter: TaskFilter): Promise<TaskListResult> {
    const table = getTableName(getSchemaName(this.#schema));
    const conditions: string[] = [];
    const params: any[] = [];
    let paramIdx = 1;

    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      const placeholders = statuses.map(() => `$${paramIdx++}`);
      conditions.push(`"status" IN (${placeholders.join(', ')})`);
      params.push(...statuses);
    }
    if (filter.agentId) {
      conditions.push(`"agent_id" = $${paramIdx++}`);
      params.push(filter.agentId);
    }
    if (filter.threadId) {
      conditions.push(`"thread_id" = $${paramIdx++}`);
      params.push(filter.threadId);
    }
    if (filter.resourceId) {
      conditions.push(`"resource_id" = $${paramIdx++}`);
      params.push(filter.resourceId);
    }
    if (filter.runId) {
      conditions.push(`"run_id" = $${paramIdx++}`);
      params.push(filter.runId);
    }
    if (filter.toolName) {
      conditions.push(`"tool_name" = $${paramIdx++}`);
      params.push(filter.toolName);
    }
    if (filter.toolCallId) {
      conditions.push(`"tool_call_id" = $${paramIdx++}`);
      params.push(filter.toolCallId);
    }
    // Date range filtering
    const dateCol =
      filter.dateFilterBy === 'startedAt'
        ? '"startedAt"'
        : filter.dateFilterBy === 'suspendedAt'
          ? '"suspendedAt"'
          : filter.dateFilterBy === 'completedAt'
            ? '"completedAt"'
            : filter.dateFilterBy === 'expiresAt'
              ? '"expiresAtZ"'
              : '"createdAt"';
    // Presence lives on the nullable naive column (see rowToTask); compare
    // times on the timezone-aware twin.
    if (filter.hasExpiresAt !== undefined) {
      conditions.push(filter.hasExpiresAt ? '"expiresAt" IS NOT NULL' : '"expiresAt" IS NULL');
    }
    if (filter.dateFilterBy === 'expiresAt' && (filter.fromDate || filter.toDate)) {
      conditions.push('"expiresAt" IS NOT NULL');
    }
    if (filter.fromDate) {
      conditions.push(`${dateCol} >= $${paramIdx++}`);
      params.push(filter.fromDate.toISOString());
    }
    if (filter.toDate) {
      conditions.push(`${dateCol} < $${paramIdx++}`);
      params.push(filter.toDate.toISOString());
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // Count total matching rows (before pagination)
    const countResult = await this.#db.readClient.oneOrNone<{ count: string }>(
      `SELECT COUNT(*) as count FROM ${table} ${where}`,
      params.slice(0, paramIdx - 1),
    );
    const total = Number(countResult?.count ?? 0);

    const orderCol =
      filter.orderBy === 'startedAt'
        ? '"startedAt"'
        : filter.orderBy === 'suspendedAt'
          ? '"suspendedAt"'
          : filter.orderBy === 'completedAt'
            ? '"completedAt"'
            : '"createdAt"';
    const direction = filter.orderDirection === 'desc' ? 'DESC' : 'ASC';

    let sql = `SELECT * FROM ${table} ${where} ORDER BY ${orderCol} ${direction}`;

    if (filter.perPage != null) {
      sql += ` LIMIT $${paramIdx++}`;
      params.push(filter.perPage);
      if (filter.page != null) {
        sql += ` OFFSET $${paramIdx++}`;
        params.push(filter.page * filter.perPage);
      }
    }

    const rows = await this.#db.readClient.manyOrNone(sql, params);
    return { tasks: rows.map(rowToTask), total };
  }

  async deleteTask(taskId: string): Promise<void> {
    const table = getTableName(getSchemaName(this.#schema));
    await this.#db.client.none(`DELETE FROM ${table} WHERE "id" = $1`, [taskId]);
  }

  async deleteTasks(filter: TaskFilter): Promise<void> {
    const table = getTableName(getSchemaName(this.#schema));
    const conditions: string[] = [];
    const params: any[] = [];
    let paramIdx = 1;

    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      const placeholders = statuses.map(() => `$${paramIdx++}`);
      conditions.push(`"status" IN (${placeholders.join(', ')})`);
      params.push(...statuses);
    }
    // Date range filtering
    const dateCol =
      filter.dateFilterBy === 'startedAt'
        ? '"startedAt"'
        : filter.dateFilterBy === 'suspendedAt'
          ? '"suspendedAt"'
          : filter.dateFilterBy === 'completedAt'
            ? '"completedAt"'
            : filter.dateFilterBy === 'expiresAt'
              ? '"expiresAtZ"'
              : '"createdAt"';
    // Presence lives on the nullable naive column (see rowToTask); compare
    // times on the timezone-aware twin.
    if (filter.hasExpiresAt !== undefined) {
      conditions.push(filter.hasExpiresAt ? '"expiresAt" IS NOT NULL' : '"expiresAt" IS NULL');
    }
    if (filter.dateFilterBy === 'expiresAt' && (filter.fromDate || filter.toDate)) {
      conditions.push('"expiresAt" IS NOT NULL');
    }
    if (filter.fromDate) {
      conditions.push(`${dateCol} >= $${paramIdx++}`);
      params.push(filter.fromDate.toISOString());
    }
    if (filter.toDate) {
      conditions.push(`${dateCol} < $${paramIdx++}`);
      params.push(filter.toDate.toISOString());
    }
    if (filter.agentId) {
      conditions.push(`"agent_id" = $${paramIdx++}`);
      params.push(filter.agentId);
    }

    if (conditions.length === 0) return; // Safety: don't delete everything

    await this.#db.client.none(`DELETE FROM ${table} WHERE ${conditions.join(' AND ')}`, params);
  }

  async getRunningCount(): Promise<number> {
    const table = getTableName(getSchemaName(this.#schema));
    const result = await this.#db.readClient.oneOrNone<{ count: string }>(
      `SELECT COUNT(*) FROM ${table} WHERE "status" = 'running'`,
    );
    return Number(result?.count ?? 0);
  }

  async getRunningCountByAgent(agentId: string): Promise<number> {
    const table = getTableName(getSchemaName(this.#schema));
    const result = await this.#db.readClient.oneOrNone<{ count: string }>(
      `SELECT COUNT(*) FROM ${table} WHERE "status" = 'running' AND "agent_id" = $1`,
      [agentId],
    );
    return Number(result?.count ?? 0);
  }
}
