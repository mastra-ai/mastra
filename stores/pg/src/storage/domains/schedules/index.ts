import type {
  Schedule,
  ScheduleFilter,
  ScheduleStatus,
  ScheduleTarget,
  ScheduleTrigger,
  ScheduleTriggerListOptions,
  ScheduleUpdate,
  CreateIndexOptions,
  TABLE_NAMES,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
} from '@mastra/core/storage';
import {
  normalizeScheduleTarget,
  SchedulesStorage,
  TABLE_SCHEDULES,
  TABLE_SCHEDULE_TRIGGERS,
  TABLE_SCHEMAS,
} from '@mastra/core/storage';
import { parseSchemaName, schemaNamePrefix } from '../../../shared/schema-name';
import type { DbClient } from '../../client';
import { PgDB, resolvePgConfig, generateTableSQL, generateIndexSQL } from '../../db';
import type { PgDomainConfig } from '../../db';
import { toPgJson } from '../../db/sanitize-json';
import { resolveTargets, runPrune } from '../../retention';

function getSchemaName(schema?: string) {
  return schema ? `"${schema}"` : '"public"';
}

function getTableName(table: string, schema?: string) {
  const quoted = `"${table}"`;
  return schema ? `${schema}.${quoted}` : quoted;
}

function parseJson<T = unknown>(val: unknown): T | undefined {
  if (val == null) return undefined;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val) as T;
    } catch {
      return val as T;
    }
  }
  return val as T;
}

function toNumber(val: unknown): number {
  if (typeof val === 'bigint') return Number(val);
  return Number(val);
}

/**
 * A tenant's rows are keyed `<TENANT_KEY_MARK><encoded tenantId>/<id>` so ids
 * only need to be unique per tenant. Encoding keeps the first `/` the
 * separator, so tenant `a` with id `b/x` and tenant `a/b` with id `x` get
 * different keys, and the mark (refused at the start of an unscoped id) keeps
 * a root id like `a/daily` from ever matching a tenant key. Every by-id query
 * also matches `tenant_id`, so a key alone never reaches another tenant.
 */
const TENANT_KEY_MARK = '\u001f';

function tenantPrefix(tenantId: string): string {
  return `${TENANT_KEY_MARK}${encodeURIComponent(tenantId)}/`;
}

function storedId(tenantId: string | undefined, id: string): string {
  return tenantId === undefined ? id : `${tenantPrefix(tenantId)}${id}`;
}

function localId(row: Record<string, any>, column: string): string {
  const id = String(row[column]);
  const tenantId = row.tenant_id;
  if (tenantId == null) return id;
  const prefix = tenantPrefix(String(tenantId));
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

function rowToSchedule(row: Record<string, any>): Schedule {
  const target = parseJson<ScheduleTarget>(row.target);
  if (!target) {
    throw new Error(`Schedule row ${row.id} has invalid target`);
  }
  const schedule: Schedule = {
    id: localId(row, 'id'),
    target: normalizeScheduleTarget(target),
    cron: String(row.cron),
    status: String(row.status) as ScheduleStatus,
    nextFireAt: toNumber(row.next_fire_at),
    createdAt: toNumber(row.created_at),
    updatedAt: toNumber(row.updated_at),
  };
  if (row.timezone != null) schedule.timezone = String(row.timezone);
  if (row.last_fire_at != null) schedule.lastFireAt = toNumber(row.last_fire_at);
  if (row.last_run_id != null) schedule.lastRunId = String(row.last_run_id);
  const metadata = parseJson<Record<string, unknown>>(row.metadata);
  if (metadata !== undefined) schedule.metadata = metadata;
  if (row.owner_type != null) schedule.ownerType = String(row.owner_type) as Schedule['ownerType'];
  if (row.owner_id != null) schedule.ownerId = String(row.owner_id);
  if (row.run_at != null) schedule.runAt = Number(row.run_at);
  if (row.end_at != null) schedule.endAt = Number(row.end_at);
  if (row.tenant_id != null) schedule.tenantId = String(row.tenant_id);
  return schedule;
}

function rowToTrigger(row: Record<string, any>): ScheduleTrigger {
  const trigger: ScheduleTrigger = {
    id: row.id != null ? String(row.id) : undefined,
    scheduleId: localId(row, 'schedule_id'),
    runId: row.run_id != null ? String(row.run_id) : null,
    scheduledFireAt: toNumber(row.scheduled_fire_at),
    actualFireAt: toNumber(row.actual_fire_at),
    outcome: String(row.outcome) as ScheduleTrigger['outcome'],
    triggerKind:
      row.trigger_kind != null ? (String(row.trigger_kind) as ScheduleTrigger['triggerKind']) : 'schedule-fire',
  };
  if (row.error != null) trigger.error = String(row.error);
  if (row.parent_trigger_id != null) trigger.parentTriggerId = String(row.parent_trigger_id);
  const metadata = parseJson<Record<string, unknown>>(row.metadata);
  if (metadata !== undefined) trigger.metadata = metadata;
  if (row.tenant_id != null) trigger.tenantId = String(row.tenant_id);
  return trigger;
}

export class SchedulesPG extends SchedulesStorage {
  #db: PgDB;
  #client: DbClient;
  #readClient: DbClient;
  #schema: string;
  #skipDefaultIndexes?: boolean;
  #indexes?: CreateIndexOptions[];
  #tenantId?: string;

  /** Tables managed by this domain */
  static readonly MANAGED_TABLES = [TABLE_SCHEDULES, TABLE_SCHEDULE_TRIGGERS] as const;

  /**
   * The fire/run history (`schedule_triggers`, one row per fire) is the growth
   * table; schedule definitions are config and excluded. Anchored on
   * `actual_fire_at`, a bigint epoch-ms column (numeric comparison, not
   * timestamptz).
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    triggers: { table: TABLE_SCHEDULE_TRIGGERS, column: 'actual_fire_at', indexed: true, anchorType: 'epoch-ms' },
  };

  constructor(config: PgDomainConfig) {
    super();
    const { client, readClient, schemaName, skipDefaultIndexes, indexes } = resolvePgConfig(config);
    this.#client = client;
    this.#readClient = readClient;
    this.#db = new PgDB({ client, readClient, schemaName, skipDefaultIndexes });
    this.#schema = schemaName || 'public';
    this.#skipDefaultIndexes = skipDefaultIndexes;
    this.#indexes = indexes?.filter(idx => (SchedulesPG.MANAGED_TABLES as readonly string[]).includes(idx.table));
  }

  forTenant(tenantId: string): SchedulesStorage {
    const view = new SchedulesPG({
      client: this.#client,
      readClient: this.#readClient,
      schemaName: this.#schema,
      skipDefaultIndexes: this.#skipDefaultIndexes,
      indexes: this.#indexes,
    });
    view.#tenantId = tenantId;
    return view;
  }

  #id(id: string): string {
    return storedId(this.#tenantId, id);
  }

  /** `tenant_id` match for this view; `$n` is pushed onto `params`. */
  #tenantCondition(params: unknown[]): string {
    if (this.#tenantId === undefined) return 'tenant_id IS NULL';
    params.push(this.#tenantId);
    return `tenant_id = $${params.length}`;
  }

  async init(): Promise<void> {
    await this.#db.createTable({
      tableName: TABLE_SCHEDULES,
      schema: TABLE_SCHEMAS[TABLE_SCHEDULES],
    });
    await this.#db.alterTable({
      tableName: TABLE_SCHEDULES,
      schema: TABLE_SCHEMAS[TABLE_SCHEDULES],
      ifNotExists: ['run_at', 'end_at', 'tenant_id'],
    });
    await this.#db.createTable({
      tableName: TABLE_SCHEDULE_TRIGGERS,
      schema: TABLE_SCHEMAS[TABLE_SCHEDULE_TRIGGERS],
    });
    await this.#db.alterTable({
      tableName: TABLE_SCHEDULE_TRIGGERS,
      schema: TABLE_SCHEMAS[TABLE_SCHEDULE_TRIGGERS],
      ifNotExists: ['tenant_id'],
    });
    await this.createDefaultIndexes();
    await this.createCustomIndexes();
  }

  /**
   * Lazily ensures a btree index exists on each configured policy's retention
   * anchor column so age-based `prune()` deletes stay fast. The default
   * composite index leads with `schedule_id`, so a bare `actual_fire_at` range
   * scan can't use it. Called from the prune path (not init) so only
   * deployments that configure retention pay the index's write/disk overhead.
   * Created even with `skipDefaultIndexes` — retention is an explicit opt-in,
   * so its supporting index is not part of the default index set.
   */
  private async ensureRetentionIndexes(policies: Record<string, TableRetentionPolicy>): Promise<void> {
    const prefix = this.#schema !== 'public' ? `${schemaNamePrefix(this.#schema)}_` : '';
    for (const [key, entry] of Object.entries(SchedulesPG.retentionTables)) {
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

  /**
   * Delete trigger (fire history) rows whose `actual_fire_at` is older than the
   * `triggers` policy's `maxAge`, batched. Schedule definitions are never pruned.
   */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    await this.ensureRetentionIndexes(policies);
    const targets = resolveTargets({
      policies,
      descriptor: SchedulesPG.retentionTables,
      order: ['triggers'],
    });
    return runPrune({ db: this.#db, domain: 'schedules', targets, options });
  }

  /**
   * Returns default index definitions for the schedules domain.
   * @param schemaPrefix - Prefix for index names (e.g. "my_schema_" or "")
   */
  static getDefaultIndexDefs(schemaPrefix: string): CreateIndexOptions[] {
    return [
      {
        name: `${schemaPrefix}idx_mastra_schedules_status_next_fire`,
        table: TABLE_SCHEDULES,
        columns: ['status', 'next_fire_at'],
      },
      {
        name: `${schemaPrefix}idx_mastra_schedules_tenant_created`,
        table: TABLE_SCHEDULES,
        columns: ['tenant_id', 'created_at'],
      },
      {
        name: `${schemaPrefix}idx_mastra_schedule_triggers_schedule_fire`,
        table: TABLE_SCHEDULE_TRIGGERS,
        columns: ['schedule_id', 'actual_fire_at DESC'],
      },
    ];
  }

  getDefaultIndexDefinitions(): CreateIndexOptions[] {
    const schemaPrefix = this.#schema !== 'public' ? `${schemaNamePrefix(this.#schema)}_` : '';
    return SchedulesPG.getDefaultIndexDefs(schemaPrefix);
  }

  async createDefaultIndexes(): Promise<void> {
    if (this.#skipDefaultIndexes) {
      return;
    }
    for (const indexDef of this.getDefaultIndexDefinitions()) {
      try {
        await this.#db.createIndex(indexDef);
      } catch (error) {
        this.logger?.warn?.(`Failed to create index ${indexDef.name}:`, error);
      }
    }
  }

  async createCustomIndexes(): Promise<void> {
    if (!this.#indexes || this.#indexes.length === 0) {
      return;
    }
    for (const indexDef of this.#indexes) {
      try {
        await this.#db.createIndex(indexDef);
      } catch (error) {
        this.logger?.warn?.(`Failed to create custom index ${indexDef.name}:`, error);
      }
    }
  }

  static getExportDDL(schemaName?: string): string[] {
    const statements: string[] = [];
    const parsedSchema = schemaName ? schemaNamePrefix(schemaName) : '';
    const schemaPrefix = parsedSchema && parsedSchema !== 'public' ? `${parsedSchema}_` : '';

    statements.push(
      generateTableSQL({
        tableName: TABLE_SCHEDULES,
        schema: TABLE_SCHEMAS[TABLE_SCHEDULES],
        schemaName,
        includeAllConstraints: true,
      }),
    );
    statements.push(
      generateTableSQL({
        tableName: TABLE_SCHEDULE_TRIGGERS,
        schema: TABLE_SCHEMAS[TABLE_SCHEDULE_TRIGGERS],
        schemaName,
        includeAllConstraints: true,
      }),
    );

    for (const idx of SchedulesPG.getDefaultIndexDefs(schemaPrefix)) {
      statements.push(generateIndexSQL(idx, schemaName));
    }

    return statements;
  }

  /** The root store clears everything; a tenant's view clears only that tenant. */
  async dangerouslyClearAll(): Promise<void> {
    if (this.#tenantId === undefined) {
      await this.#db.clearTable({ tableName: TABLE_SCHEDULE_TRIGGERS });
      await this.#db.clearTable({ tableName: TABLE_SCHEDULES });
      return;
    }
    for (const table of [TABLE_SCHEDULE_TRIGGERS, TABLE_SCHEDULES] as const) {
      const params: unknown[] = [];
      await this.#client.none(`DELETE FROM ${this.#table(table)} WHERE ${this.#tenantCondition(params)}`, params);
    }
  }

  #table(tableName: typeof TABLE_SCHEDULES | typeof TABLE_SCHEDULE_TRIGGERS): string {
    const schema = parseSchemaName(this.#schema);
    return getTableName(tableName, getSchemaName(schema));
  }

  async createSchedule(schedule: Schedule): Promise<Schedule> {
    if (this.#tenantId === undefined && schedule.id.startsWith(TENANT_KEY_MARK)) {
      throw new Error(`Schedule id "${schedule.id}" may not start with a control character`);
    }
    const existing = await this.#getSchedule(this.#client, schedule.id);
    if (existing) {
      throw new Error(`Schedule with id "${schedule.id}" already exists`);
    }
    await this.#db.insert({
      tableName: TABLE_SCHEDULES,
      record: {
        id: this.#id(schedule.id),
        target: schedule.target,
        cron: schedule.cron,
        timezone: schedule.timezone ?? null,
        status: schedule.status,
        next_fire_at: schedule.nextFireAt,
        last_fire_at: schedule.lastFireAt ?? null,
        last_run_id: schedule.lastRunId ?? null,
        created_at: schedule.createdAt,
        updated_at: schedule.updatedAt,
        metadata: schedule.metadata ?? null,
        owner_type: schedule.ownerType ?? null,
        owner_id: schedule.ownerId ?? null,
        run_at: schedule.runAt ?? null,
        end_at: schedule.endAt ?? null,
        tenant_id: this.#tenantId ?? null,
      },
    });
    const { tenantId: _ignored, ...rest } = schedule;
    return this.#tenantId === undefined ? rest : { ...rest, tenantId: this.#tenantId };
  }

  async getSchedule(id: string): Promise<Schedule | null> {
    return this.#getSchedule(this.#readClient, id);
  }

  /**
   * Same lookup against an explicit client. Mutation paths pass the writer so a
   * lagging read replica cannot yield stale or missing rows mid-update.
   */
  async #getSchedule(client: DbClient, id: string): Promise<Schedule | null> {
    const params: unknown[] = [this.#id(id)];
    const row = await client.oneOrNone<Record<string, any>>(
      `SELECT * FROM ${this.#table(TABLE_SCHEDULES)} WHERE id = $1 AND ${this.#tenantCondition(params)}`,
      params,
    );
    return row ? rowToSchedule(row) : null;
  }

  async listSchedules(filter?: ScheduleFilter): Promise<Schedule[]> {
    const params: unknown[] = [];
    const conditions: string[] = [this.#tenantCondition(params)];

    if (filter?.status) {
      params.push(filter.status);
      conditions.push(`status = $${params.length}`);
    }
    if (filter?.workflowId) {
      // target is jsonb; ->> extracts a text field.
      params.push(filter.workflowId);
      conditions.push(`target->>'workflowId' = $${params.length}`);
    }
    if (filter?.ownerType !== undefined) {
      if (filter.ownerType === null) {
        conditions.push('owner_type IS NULL');
      } else {
        params.push(filter.ownerType);
        conditions.push(`owner_type = $${params.length}`);
      }
    }
    if (filter?.ownerId !== undefined) {
      if (filter.ownerId === null) {
        conditions.push('owner_id IS NULL');
      } else {
        params.push(filter.ownerId);
        conditions.push(`owner_id = $${params.length}`);
      }
    }

    const rows = await this.#readClient.manyOrNone<Record<string, any>>(
      `SELECT * FROM ${this.#table(TABLE_SCHEDULES)} WHERE ${conditions.join(' AND ')} ORDER BY created_at ASC`,
      params,
    );
    return rows.map(rowToSchedule);
  }

  async listDueSchedules(now: number, limit?: number, options?: { unscoped?: boolean }): Promise<Schedule[]> {
    const cap = limit ?? 100;
    // Without a tenant this spans every tenant, so one tick claims for all of them.
    const params: unknown[] = ['active', now, cap];
    const tenant =
      this.#tenantId !== undefined
        ? `AND ${this.#tenantCondition(params)}`
        : options?.unscoped
          ? 'AND tenant_id IS NULL'
          : '';
    const rows = await this.#client.manyOrNone<Record<string, any>>(
      `SELECT * FROM ${this.#table(TABLE_SCHEDULES)}
       WHERE status = $1 AND next_fire_at <= $2 ${tenant}
       ORDER BY next_fire_at ASC
       LIMIT $3`,
      params,
    );
    return rows.map(rowToSchedule);
  }

  async updateSchedule(id: string, patch: ScheduleUpdate): Promise<Schedule> {
    const setClauses: string[] = [];
    const params: unknown[] = [];

    const push = (frag: string, value: unknown) => {
      params.push(value);
      setClauses.push(frag.replace('?', `$${params.length}`));
    };

    if ('cron' in patch && patch.cron !== undefined) push('cron = ?', patch.cron);
    if ('timezone' in patch) push('timezone = ?', patch.timezone ?? null);
    if ('status' in patch && patch.status !== undefined) push('status = ?', patch.status);
    if ('nextFireAt' in patch && patch.nextFireAt !== undefined) push('next_fire_at = ?', patch.nextFireAt);
    if ('target' in patch && patch.target !== undefined) {
      push('target = ?::jsonb', toPgJson(patch.target));
    }
    if ('metadata' in patch) {
      push('metadata = ?::jsonb', patch.metadata != null ? toPgJson(patch.metadata) : null);
    }
    if ('ownerType' in patch) push('owner_type = ?', (patch.ownerType as string | undefined) ?? null);
    if ('ownerId' in patch) push('owner_id = ?', (patch.ownerId as string | undefined) ?? null);
    if ('runAt' in patch) push('run_at = ?', patch.runAt ?? null);
    if ('endAt' in patch) push('end_at = ?', patch.endAt ?? null);

    push('updated_at = ?', Date.now());

    if (setClauses.length === 1) {
      // Only updated_at — nothing meaningful to patch
      const existing = await this.#getSchedule(this.#client, id);
      if (!existing) throw new Error(`Schedule ${id} not found`);
      return existing;
    }

    params.push(this.#id(id));
    const idParam = params.length;
    await this.#client.none(
      `UPDATE ${this.#table(TABLE_SCHEDULES)} SET ${setClauses.join(', ')} WHERE id = $${idParam} AND ${this.#tenantCondition(params)}`,
      params,
    );

    const updated = await this.#getSchedule(this.#client, id);
    if (!updated) throw new Error(`Schedule ${id} not found`);
    return updated;
  }

  async updateScheduleNextFire(
    id: string,
    expectedNextFireAt: number,
    newNextFireAt: number,
    lastFireAt: number,
    lastRunId: string,
    newStatus?: ScheduleStatus,
  ): Promise<boolean> {
    const params: unknown[] = [
      newNextFireAt,
      lastFireAt,
      lastRunId,
      Date.now(),
      this.#id(id),
      expectedNextFireAt,
      'active',
      newStatus ?? null,
    ];
    const result = await this.#client.query(
      `UPDATE ${this.#table(TABLE_SCHEDULES)}
       SET next_fire_at = $1, last_fire_at = $2, last_run_id = $3, updated_at = $4, status = COALESCE($8, status)
       WHERE id = $5 AND next_fire_at = $6 AND status = $7 AND ${this.#tenantCondition(params)}`,
      params,
    );
    return (result.rowCount ?? 0) > 0;
  }

  async deleteSchedule(id: string): Promise<void> {
    const triggerParams: unknown[] = [this.#id(id)];
    await this.#client.none(
      `DELETE FROM ${this.#table(TABLE_SCHEDULE_TRIGGERS)} WHERE schedule_id = $1 AND ${this.#tenantCondition(triggerParams)}`,
      triggerParams,
    );
    const params: unknown[] = [this.#id(id)];
    await this.#client.none(
      `DELETE FROM ${this.#table(TABLE_SCHEDULES)} WHERE id = $1 AND ${this.#tenantCondition(params)}`,
      params,
    );
  }

  async recordTrigger(trigger: ScheduleTrigger): Promise<void> {
    const id = trigger.id ?? crypto.randomUUID();
    await this.#db.insert({
      tableName: TABLE_SCHEDULE_TRIGGERS,
      record: {
        id,
        schedule_id: this.#id(trigger.scheduleId),
        run_id: trigger.runId,
        scheduled_fire_at: trigger.scheduledFireAt,
        actual_fire_at: trigger.actualFireAt,
        outcome: trigger.outcome,
        error: trigger.error ?? null,
        trigger_kind: trigger.triggerKind ?? 'schedule-fire',
        parent_trigger_id: trigger.parentTriggerId ?? null,
        metadata: trigger.metadata ?? null,
        tenant_id: this.#tenantId ?? null,
      },
    });
  }

  async listTriggers(scheduleId: string, opts?: ScheduleTriggerListOptions): Promise<ScheduleTrigger[]> {
    const params: unknown[] = [];
    const conditions: string[] = [this.#tenantCondition(params)];

    params.push(this.#id(scheduleId));
    conditions.push(`schedule_id = $${params.length}`);

    if (opts?.fromActualFireAt != null) {
      params.push(opts.fromActualFireAt);
      conditions.push(`actual_fire_at >= $${params.length}`);
    }
    if (opts?.toActualFireAt != null) {
      params.push(opts.toActualFireAt);
      conditions.push(`actual_fire_at < $${params.length}`);
    }

    let limitClause = '';
    if (opts?.limit != null) {
      params.push(Math.floor(opts.limit));
      limitClause = `LIMIT $${params.length}`;
    }

    const rows = await this.#readClient.manyOrNone<Record<string, any>>(
      `SELECT * FROM ${this.#table(TABLE_SCHEDULE_TRIGGERS)}
       WHERE ${conditions.join(' AND ')}
       ORDER BY actual_fire_at DESC
       ${limitClause}`,
      params,
    );
    return rows.map(rowToTrigger);
  }
}
