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

function rowToSchedule(row: Record<string, any>): Schedule {
  const target = parseJson<ScheduleTarget>(row.target);
  if (!target) {
    throw new Error(`Schedule row ${row.id} has invalid target`);
  }
  const schedule: Schedule = {
    id: String(row.id),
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
  return schedule;
}

function rowToTrigger(row: Record<string, any>): ScheduleTrigger {
  const trigger: ScheduleTrigger = {
    id: row.id != null ? String(row.id) : undefined,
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
  return trigger;
}

const TENANT_COLUMN = { tenant_id: { type: 'text', nullable: true } } as const;
const SCHEDULES_SCHEMA = { ...TABLE_SCHEMAS[TABLE_SCHEDULES], ...TENANT_COLUMN };
const TRIGGERS_SCHEMA = { ...TABLE_SCHEMAS[TABLE_SCHEDULE_TRIGGERS], ...TENANT_COLUMN };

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
    // tenant_id is defined here, not taken from core, so tables gain it even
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
      [TABLE_SCHEDULE_TRIGGERS, 'tenant_id'],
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

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.deleteData({ tableName: TABLE_SCHEDULE_TRIGGERS });
    await this.#db.deleteData({ tableName: TABLE_SCHEDULES });
  }

  /** Delete schedule fire history older than the `triggers` policy's `maxAge`, batched. */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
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
        id: schedule.id,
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
      },
    });
    return schedule;
  }

  async getSchedule(id: string): Promise<Schedule | null> {
    const result = await this.#client.execute({
      sql: `SELECT ${buildSelectColumns(TABLE_SCHEDULES)} FROM ${TABLE_SCHEDULES} WHERE id = ?`,
      args: [id],
    });
    const row = result.rows[0];
    return row ? rowToSchedule(row as Record<string, any>) : null;
  }

  async listSchedules(filter?: ScheduleFilter): Promise<Schedule[]> {
    const conditions: string[] = [];
    const params: InValue[] = [];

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

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await this.#client.execute({
      sql: `SELECT ${buildSelectColumns(TABLE_SCHEDULES)} FROM ${TABLE_SCHEDULES} ${where} ORDER BY created_at ASC`,
      args: params,
    });
    return result.rows.map(r => rowToSchedule(r as Record<string, any>));
  }

  async listDueSchedules(now: number, limit?: number, options?: { unscoped?: boolean }): Promise<Schedule[]> {
    const cap = limit ?? 100;
    const result = await this.#client.execute({
      sql: `SELECT ${buildSelectColumns(TABLE_SCHEDULES)} FROM ${TABLE_SCHEDULES}
            WHERE status = ? AND next_fire_at <= ?${options?.unscoped ? ' AND tenant_id IS NULL' : ''}
            ORDER BY next_fire_at ASC
            LIMIT ?`,
      args: ['active', now, cap],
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
    params.push(id);

    if (setClauses.length === 1) {
      // Only updated_at — nothing meaningful to patch
      const existing = await this.getSchedule(id);
      if (!existing) throw new Error(`Schedule ${id} not found`);
      return existing;
    }

    await this.#client.execute({
      sql: `UPDATE ${TABLE_SCHEDULES} SET ${setClauses.join(', ')} WHERE id = ?`,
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
    const result = await this.#client.execute({
      sql: `UPDATE ${TABLE_SCHEDULES}
            SET next_fire_at = ?, last_fire_at = ?, last_run_id = ?, updated_at = ?, status = COALESCE(?, status)
            WHERE id = ? AND next_fire_at = ? AND status = ?`,
      args: [newNextFireAt, lastFireAt, lastRunId, Date.now(), newStatus ?? null, id, expectedNextFireAt, 'active'],
    });
    return (result.rowsAffected ?? 0) > 0;
  }

  async deleteSchedule(id: string): Promise<void> {
    await this.#client.execute({
      sql: `DELETE FROM ${TABLE_SCHEDULE_TRIGGERS} WHERE schedule_id = ?`,
      args: [id],
    });
    await this.#client.execute({
      sql: `DELETE FROM ${TABLE_SCHEDULES} WHERE id = ?`,
      args: [id],
    });
  }

  async recordTrigger(trigger: ScheduleTrigger): Promise<void> {
    const id = trigger.id ?? crypto.randomUUID();
    await this.#db.insert({
      tableName: TABLE_SCHEDULE_TRIGGERS,
      record: {
        id,
        schedule_id: trigger.scheduleId,
        run_id: trigger.runId,
        scheduled_fire_at: trigger.scheduledFireAt,
        actual_fire_at: trigger.actualFireAt,
        outcome: trigger.outcome,
        error: trigger.error ?? null,
        trigger_kind: trigger.triggerKind ?? 'schedule-fire',
        parent_trigger_id: trigger.parentTriggerId ?? null,
        metadata: trigger.metadata ?? null,
      },
    });
  }

  async listTriggers(scheduleId: string, opts?: ScheduleTriggerListOptions): Promise<ScheduleTrigger[]> {
    const conditions: string[] = ['schedule_id = ?'];
    const params: InValue[] = [scheduleId];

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
      sql: `SELECT ${buildSelectColumns(TABLE_SCHEDULE_TRIGGERS)} FROM ${TABLE_SCHEDULE_TRIGGERS}
            WHERE ${conditions.join(' AND ')}
            ORDER BY actual_fire_at DESC
            ${limitClause}`,
      args: params,
    });
    return result.rows.map(r => rowToTrigger(r as Record<string, any>));
  }
}
