import type {
  Schedule,
  ScheduleFilter,
  ScheduleTrigger,
  ScheduleTriggerListOptions,
  ScheduleStatus,
  ScheduleTarget,
  ScheduleUpdate,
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
import { LibSQLDB, resolveClient } from '../../db';
import type { LibSQLDomainConfig } from '../../db';
import type { SqliteClient as Client, SqliteInValue as InValue } from '../../db/client';
import { buildSelectColumns } from '../../db/utils';
import { runPrune, resolveTargets } from '../../retention';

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

/** Public id: a tenant row keeps it in `tenant_key`; a row without a tenant in `id`. */
function publicId(row: Record<string, any>): string {
  return String(row.tenant_key ?? row.id);
}

function rowToSchedule(row: Record<string, any>): Schedule {
  const target = parseJson<ScheduleTarget>(row.target);
  if (!target) {
    throw new Error(`Schedule row ${row.id} has invalid target`);
  }
  const schedule: Schedule = {
    id: publicId(row),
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
  if (row.run_at != null) schedule.runAt = toNumber(row.run_at);
  if (row.end_at != null) schedule.endAt = toNumber(row.end_at);
  if (row.tenant_id != null) schedule.tenantId = String(row.tenant_id);
  return schedule;
}

function rowToTrigger(row: Record<string, any>): ScheduleTrigger {
  const trigger: ScheduleTrigger = {
    id: row.id != null ? publicId(row) : undefined,
    scheduleId: String(row.schedule_id),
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

/**
 * Rows without a tenant keep their public id in `id`, as before tenants. A
 * tenant's row gets a random `id` and keeps its public id in `tenant_key`, unique
 * per tenant, so tenants share ids freely and existing ids never block one.
 */
const TENANT_COLUMNS = {
  tenant_id: { type: 'text', nullable: true },
  tenant_key: { type: 'text', nullable: true },
} as const;
const SCHEDULES_SCHEMA = { ...TABLE_SCHEMAS[TABLE_SCHEDULES], ...TENANT_COLUMNS };
const TRIGGERS_SCHEMA = { ...TABLE_SCHEMAS[TABLE_SCHEDULE_TRIGGERS], ...TENANT_COLUMNS };

/** Core's columns (JSON decoded) plus the tenant columns core may not know about. */
function selectColumns(table: typeof TABLE_SCHEDULES | typeof TABLE_SCHEDULE_TRIGGERS): string {
  const extra = Object.keys(TENANT_COLUMNS).filter(col => !(col in TABLE_SCHEMAS[table]));
  return [buildSelectColumns(table), ...extra.map(col => `"${col}"`)].join(', ');
}

export class SchedulesLibSQL extends SchedulesStorage {
  /**
   * The fire/run history (`schedule_triggers`, one row per fire) is the growth
   * table; schedule definitions are config and excluded. Anchored on
   * `actual_fire_at`, a bigint epoch-ms column (numeric comparison, not ISO).
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    triggers: { table: TABLE_SCHEDULE_TRIGGERS, column: 'actual_fire_at', indexed: true, anchorType: 'epoch-ms' },
  };

  #db: LibSQLDB;
  #client: Client;
  #config: LibSQLDomainConfig;
  #tenantId?: string;

  constructor(config: LibSQLDomainConfig) {
    super();
    const client = resolveClient(config);
    this.#client = client;
    this.#config = config;
    this.#db = new LibSQLDB({
      client,
      maxRetries: config.maxRetries,
      initialBackoffMs: config.initialBackoffMs,
      getLogger: () => this.logger,
    });
  }

  forTenant(tenantId: string): SchedulesStorage {
    const view = new SchedulesLibSQL({
      client: this.#client,
      maxRetries: this.#config.maxRetries,
      initialBackoffMs: this.#config.initialBackoffMs,
    });
    view.#tenantId = tenantId;
    return view;
  }

  /** `tenant_id` match for this view; its value is pushed onto `args`. */
  #tenantCondition(args: InValue[]): string {
    if (this.#tenantId === undefined) return 'tenant_id IS NULL';
    args.push(this.#tenantId);
    return 'tenant_id = ?';
  }

  /** Matches the row with this public id in this view; values are pushed onto `args`. */
  #byId(id: string, args: InValue[]): string {
    args.push(id);
    if (this.#tenantId === undefined) return 'id = ? AND tenant_id IS NULL';
    return `tenant_key = ? AND ${this.#tenantCondition(args)}`;
  }

  /** `id` and `tenant_key` for a new row with this public id. */
  #keys(id: string): { id: string; tenant_key: string | null } {
    return this.#tenantId === undefined ? { id, tenant_key: null } : { id: crypto.randomUUID(), tenant_key: id };
  }

  async init(): Promise<void> {
    // tenant_id and tenant_key are defined here, not taken from core, so tables gain it even
    // when an older @mastra/core (whose schemas predate tenants) is installed.
    await this.#migrateLegacyTriggersTable();

    await this.#db.createTable({
      tableName: TABLE_SCHEDULES,
      schema: SCHEDULES_SCHEMA,
    });
    await this.#db.createTable({
      tableName: TABLE_SCHEDULE_TRIGGERS,
      schema: TRIGGERS_SCHEMA,
    });
    // Columns added after the first release. Another process sharing the
    // database may add one between our check and ALTER; that is fine.
    const added: Array<[typeof TABLE_SCHEDULES | typeof TABLE_SCHEDULE_TRIGGERS, string]> = [
      [TABLE_SCHEDULES, 'run_at'],
      [TABLE_SCHEDULES, 'end_at'],
      [TABLE_SCHEDULES, 'tenant_id'],
      [TABLE_SCHEDULES, 'tenant_key'],
      [TABLE_SCHEDULE_TRIGGERS, 'tenant_id'],
      [TABLE_SCHEDULE_TRIGGERS, 'tenant_key'],
    ];
    for (const [tableName, column] of added) {
      try {
        await this.#db.alterTable({
          tableName,
          schema: tableName === TABLE_SCHEDULES ? SCHEDULES_SCHEMA : TRIGGERS_SCHEMA,
          ifNotExists: [column],
        });
      } catch (error) {
        if (!(await this.#db.hasColumn(tableName, column))) throw error;
      }
    }
    // Tables created before ownership support lack these columns. Another
    // process sharing the database may add them between our check and ALTER;
    // that duplicate-column failure is fine once both columns exist.
    try {
      await this.#db.alterTable({
        tableName: TABLE_SCHEDULES,
        schema: SCHEDULES_SCHEMA,
        ifNotExists: ['owner_type', 'owner_id'],
      });
    } catch (error) {
      const migrated =
        (await this.#db.hasColumn(TABLE_SCHEDULES, 'owner_type')) &&
        (await this.#db.hasColumn(TABLE_SCHEDULES, 'owner_id'));
      if (!migrated) throw error;
    }

    await this.#client.batch(
      [
        {
          sql: `CREATE INDEX IF NOT EXISTS idx_schedules_status_next_fire ON "${TABLE_SCHEDULES}" ("status", "next_fire_at")`,
          args: [],
        },
        {
          sql: `CREATE INDEX IF NOT EXISTS idx_schedule_triggers_schedule_fire ON "${TABLE_SCHEDULE_TRIGGERS}" ("schedule_id", "actual_fire_at")`,
          args: [],
        },
        // One public id per tenant; NULLs are distinct, so rows without a tenant never collide here.
        {
          sql: `CREATE UNIQUE INDEX IF NOT EXISTS mastra_schedules_tenant_key ON "${TABLE_SCHEDULES}" ("tenant_id", "tenant_key")`,
          args: [],
        },
        {
          sql: `CREATE UNIQUE INDEX IF NOT EXISTS mastra_schedule_triggers_tenant_key ON "${TABLE_SCHEDULE_TRIGGERS}" ("tenant_id", "tenant_key")`,
          args: [],
        },
      ],
      'write',
    );
  }

  /**
   * Trigger tables created before the ownership/audit schema change are keyed
   * by `run_id` (NOT NULL) and store `status` instead of `outcome`. SQLite
   * cannot change a primary key or rename-and-retype in place, so the table is
   * rebuilt in the current shape inside one write transaction. Legacy run ids
   * are unique, so they become the new row ids.
   */
  async #migrateLegacyTriggersTable(): Promise<void> {
    const isLegacy = async () =>
      (await this.#db.hasColumn(TABLE_SCHEDULE_TRIGGERS, 'status')) &&
      !(await this.#db.hasColumn(TABLE_SCHEDULE_TRIGGERS, 'outcome'));
    if (!(await isLegacy())) return;

    const shadow = `${TABLE_SCHEDULE_TRIGGERS}__legacy_rebuild`;
    try {
      await this.#client.batch(
        [
          `DROP TABLE IF EXISTS "${shadow}"`,
          `CREATE TABLE "${shadow}" (
            "id" TEXT NOT NULL PRIMARY KEY,
            "schedule_id" TEXT NOT NULL,
            "run_id" TEXT,
            "scheduled_fire_at" INTEGER NOT NULL,
            "actual_fire_at" INTEGER NOT NULL,
            "outcome" TEXT NOT NULL,
            "error" TEXT,
            "trigger_kind" TEXT NOT NULL,
            "parent_trigger_id" TEXT,
            "metadata" TEXT
          )`,
          `INSERT INTO "${shadow}" ("id", "schedule_id", "run_id", "scheduled_fire_at", "actual_fire_at", "outcome", "error", "trigger_kind")
           SELECT "run_id", "schedule_id", "run_id", "scheduled_fire_at", "actual_fire_at", "status", "error", 'schedule-fire'
           FROM "${TABLE_SCHEDULE_TRIGGERS}"`,
          `DROP TABLE "${TABLE_SCHEDULE_TRIGGERS}"`,
          `ALTER TABLE "${shadow}" RENAME TO "${TABLE_SCHEDULE_TRIGGERS}"`,
        ],
        'write',
      );
    } catch (error) {
      // Another process sharing this database may have rebuilt the table first.
      if (await isLegacy()) throw error;
    }
  }

  /** The root store clears everything; a tenant's view clears only that tenant. */
  async dangerouslyClearAll(): Promise<void> {
    if (this.#tenantId === undefined) {
      await this.#db.deleteData({ tableName: TABLE_SCHEDULE_TRIGGERS });
      await this.#db.deleteData({ tableName: TABLE_SCHEDULES });
      return;
    }
    for (const table of [TABLE_SCHEDULE_TRIGGERS, TABLE_SCHEDULES]) {
      const args: InValue[] = [];
      await this.#client.execute({ sql: `DELETE FROM ${table} WHERE ${this.#tenantCondition(args)}`, args });
    }
  }

  /** Delete schedule fire history older than the `triggers` policy's `maxAge`, batched. */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    if (this.#tenantId !== undefined) throw new Error('Prune schedule history from the root store, not a tenant view');
    const targets = resolveTargets({
      policies,
      descriptor: SchedulesLibSQL.retentionTables,
      order: ['triggers'],
    });
    return runPrune({ db: this.#db, domain: 'schedules', targets, options, logger: this.logger });
  }

  async createSchedule(schedule: Schedule): Promise<Schedule> {
    const existing = await this.getSchedule(schedule.id);
    if (existing) {
      throw new Error(`Schedule with id "${schedule.id}" already exists`);
    }
    await this.#db.insert({
      tableName: TABLE_SCHEDULES,
      record: {
        ...this.#keys(schedule.id),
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
    const args: InValue[] = [];
    const where = this.#byId(id, args);
    const result = await this.#client.execute({
      sql: `SELECT ${selectColumns(TABLE_SCHEDULES)} FROM ${TABLE_SCHEDULES} WHERE ${where}`,
      args,
    });
    const row = result.rows[0];
    return row ? rowToSchedule(row as Record<string, any>) : null;
  }

  async listSchedules(filter?: ScheduleFilter): Promise<Schedule[]> {
    const params: InValue[] = [];
    const conditions: string[] = [this.#tenantCondition(params)];

    if (filter?.status) {
      conditions.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.workflowId) {
      // target is JSON; SQLite json_extract works on TEXT and JSONB
      conditions.push("json_extract(target, '$.workflowId') = ?");
      params.push(filter.workflowId);
    }
    if (filter?.ownerType !== undefined) {
      if (filter.ownerType === null) {
        conditions.push('owner_type IS NULL');
      } else {
        conditions.push('owner_type = ?');
        params.push(filter.ownerType);
      }
    }
    if (filter?.ownerId !== undefined) {
      if (filter.ownerId === null) {
        conditions.push('owner_id IS NULL');
      } else {
        conditions.push('owner_id = ?');
        params.push(filter.ownerId);
      }
    }

    const result = await this.#client.execute({
      sql: `SELECT ${selectColumns(TABLE_SCHEDULES)} FROM ${TABLE_SCHEDULES} WHERE ${conditions.join(' AND ')} ORDER BY created_at ASC`,
      args: params,
    });
    return result.rows.map(r => rowToSchedule(r as Record<string, any>));
  }

  async listDueSchedules(
    now: number,
    limit?: number,
    options?: { unscoped?: boolean; tenants?: boolean },
  ): Promise<Schedule[]> {
    const cap = limit ?? 100;
    // Without a tenant this spans every tenant, so one tick claims for all of them.
    const args: InValue[] = ['active', now];
    const tenant =
      this.#tenantId !== undefined
        ? ` AND ${this.#tenantCondition(args)}`
        : options?.unscoped
          ? ' AND tenant_id IS NULL'
          : options?.tenants
            ? ' AND tenant_id IS NOT NULL'
            : '';
    args.push(cap);
    const result = await this.#client.execute({
      sql: `SELECT ${selectColumns(TABLE_SCHEDULES)} FROM ${TABLE_SCHEDULES}
            WHERE status = ? AND next_fire_at <= ?${tenant}
            ORDER BY next_fire_at ASC
            LIMIT ?`,
      args,
    });
    return result.rows.map(r => rowToSchedule(r as Record<string, any>));
  }

  async updateSchedule(id: string, patch: ScheduleUpdate): Promise<Schedule> {
    const setClauses: string[] = [];
    const params: InValue[] = [];

    if ('cron' in patch && patch.cron !== undefined) {
      setClauses.push('cron = ?');
      params.push(patch.cron);
    }
    if ('timezone' in patch) {
      setClauses.push('timezone = ?');
      params.push(patch.timezone ?? null);
    }
    if ('status' in patch && patch.status !== undefined) {
      setClauses.push('status = ?');
      params.push(patch.status);
    }
    if ('nextFireAt' in patch && patch.nextFireAt !== undefined) {
      setClauses.push('next_fire_at = ?');
      params.push(patch.nextFireAt);
    }
    if ('target' in patch && patch.target !== undefined) {
      setClauses.push('target = jsonb(?)');
      params.push(JSON.stringify(patch.target));
    }
    if ('metadata' in patch) {
      setClauses.push('metadata = jsonb(?)');
      params.push(patch.metadata != null ? JSON.stringify(patch.metadata) : null);
    }
    if ('ownerType' in patch) {
      setClauses.push('owner_type = ?');
      params.push((patch.ownerType as string | undefined) ?? null);
    }
    if ('ownerId' in patch) {
      setClauses.push('owner_id = ?');
      params.push((patch.ownerId as string | undefined) ?? null);
    }
    if ('runAt' in patch) {
      setClauses.push('run_at = ?');
      params.push(patch.runAt ?? null);
    }
    if ('endAt' in patch) {
      setClauses.push('end_at = ?');
      params.push(patch.endAt ?? null);
    }

    setClauses.push('updated_at = ?');
    params.push(Date.now());
    const where = this.#byId(id, params);

    if (setClauses.length === 1) {
      // Only updated_at — nothing meaningful to patch
      const existing = await this.getSchedule(id);
      if (!existing) throw new Error(`Schedule ${id} not found`);
      return existing;
    }

    await this.#client.execute({
      sql: `UPDATE ${TABLE_SCHEDULES} SET ${setClauses.join(', ')} WHERE ${where}`,
      args: params,
    });

    const updated = await this.getSchedule(id);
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
    const args: InValue[] = [
      newNextFireAt,
      lastFireAt,
      lastRunId,
      Date.now(),
      newStatus ?? null,
      expectedNextFireAt,
      'active',
    ];
    const where = this.#byId(id, args);
    const result = await this.#client.execute({
      sql: `UPDATE ${TABLE_SCHEDULES}
            SET next_fire_at = ?, last_fire_at = ?, last_run_id = ?, updated_at = ?, status = COALESCE(?, status)
            WHERE next_fire_at = ? AND status = ? AND ${where}`,
      args,
    });
    return (result.rowsAffected ?? 0) > 0;
  }

  async deleteSchedule(id: string): Promise<void> {
    const triggerArgs: InValue[] = [id];
    const tenant = this.#tenantCondition(triggerArgs);
    await this.#client.execute({
      sql: `DELETE FROM ${TABLE_SCHEDULE_TRIGGERS} WHERE schedule_id = ? AND ${tenant}`,
      args: triggerArgs,
    });
    const args: InValue[] = [];
    const where = this.#byId(id, args);
    await this.#client.execute({ sql: `DELETE FROM ${TABLE_SCHEDULES} WHERE ${where}`, args });
  }

  async recordTrigger(trigger: ScheduleTrigger): Promise<void> {
    const id = trigger.id ?? crypto.randomUUID();
    await this.#db.insert({
      tableName: TABLE_SCHEDULE_TRIGGERS,
      record: {
        ...this.#keys(id),
        schedule_id: trigger.scheduleId,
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
    const params: InValue[] = [scheduleId];
    const conditions: string[] = ['schedule_id = ?', this.#tenantCondition(params)];

    if (opts?.fromActualFireAt != null) {
      conditions.push('actual_fire_at >= ?');
      params.push(opts.fromActualFireAt);
    }
    if (opts?.toActualFireAt != null) {
      conditions.push('actual_fire_at < ?');
      params.push(opts.toActualFireAt);
    }

    const limitClause = opts?.limit != null ? `LIMIT ${Math.floor(opts.limit)}` : '';
    const result = await this.#client.execute({
      sql: `SELECT ${selectColumns(TABLE_SCHEDULE_TRIGGERS)} FROM ${TABLE_SCHEDULE_TRIGGERS}
            WHERE ${conditions.join(' AND ')}
            ORDER BY actual_fire_at DESC
            ${limitClause}`,
      args: params,
    });
    return result.rows.map(r => rowToTrigger(r as Record<string, any>));
  }
}
