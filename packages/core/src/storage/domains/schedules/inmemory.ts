import type { InMemoryDB } from '../inmemory-db';
import type {
  Schedule,
  ScheduleFilter,
  ScheduleStatus,
  ScheduleTrigger,
  ScheduleTriggerListOptions,
  ScheduleUpdate,
} from './base';
import { normalizeScheduleTarget, SchedulesStorage } from './base';

function clone<T>(value: T): T {
  return value == null ? value : (JSON.parse(JSON.stringify(value)) as T);
}

/** Clone a stored row, normalizing legacy target discriminators on the way out. */
function cloneRow(row: Schedule): Schedule {
  const copy = clone(row);
  copy.target = normalizeScheduleTarget(copy.target);
  return copy;
}

export class InMemorySchedulesStorage extends SchedulesStorage {
  private db: InMemoryDB;
  readonly #tenantId?: string;

  constructor({ db, tenantId }: { db: InMemoryDB; tenantId?: string }) {
    super();
    this.db = db;
    this.#tenantId = tenantId;
  }

  forTenant(tenantId: string): SchedulesStorage {
    return new InMemorySchedulesStorage({ db: this.db, tenantId });
  }

  /** Map key: root and tenant keys start differently, so neither can reach the other's rows. */
  #key(id: string): string {
    return this.#tenantId === undefined ? `root:${id}` : `tenant:${encodeURIComponent(this.#tenantId)}/${id}`;
  }

  #mine(row: { tenantId?: string }): boolean {
    return row.tenantId === this.#tenantId;
  }

  /** The root store clears everything; a tenant's view clears only that tenant. */
  async dangerouslyClearAll(): Promise<void> {
    if (this.#tenantId === undefined) {
      this.db.schedules.clear();
      this.db.scheduleTriggers.length = 0;
      return;
    }
    for (const [key, row] of this.db.schedules) if (this.#mine(row)) this.db.schedules.delete(key);
    const triggers = this.db.scheduleTriggers;
    let kept = 0;
    for (const row of triggers) if (!this.#mine(row)) triggers[kept++] = row;
    triggers.length = kept;
  }

  async createSchedule(schedule: Schedule): Promise<Schedule> {
    const key = this.#key(schedule.id);
    if (this.db.schedules.has(key)) {
      throw new Error(`Schedule ${schedule.id} already exists`);
    }
    const { tenantId: _ignored, ...rest } = schedule;
    const stored = clone<Schedule>(this.#tenantId === undefined ? rest : { ...rest, tenantId: this.#tenantId });
    this.db.schedules.set(key, stored);
    return clone(stored);
  }

  async getSchedule(id: string): Promise<Schedule | null> {
    const found = this.db.schedules.get(this.#key(id));
    return found ? cloneRow(found) : null;
  }

  async listSchedules(filter?: ScheduleFilter): Promise<Schedule[]> {
    let rows = Array.from(this.db.schedules.values()).filter(r => this.#mine(r));
    if (filter?.status) {
      rows = rows.filter(r => r.status === filter.status);
    }
    if (filter?.workflowId) {
      rows = rows.filter(r => r.target.type === 'workflow' && r.target.workflowId === filter.workflowId);
    }
    if (filter?.ownerType !== undefined) {
      rows = rows.filter(r => (r.ownerType ?? null) === filter.ownerType);
    }
    if (filter?.ownerId !== undefined) {
      rows = rows.filter(r => (r.ownerId ?? null) === filter.ownerId);
    }
    rows.sort((a, b) => a.createdAt - b.createdAt);
    return rows.map(cloneRow);
  }

  async listDueSchedules(
    now: number,
    limit?: number,
    options?: { unscoped?: boolean; tenants?: boolean },
  ): Promise<Schedule[]> {
    const due: Schedule[] = [];
    for (const row of this.db.schedules.values()) {
      // A store without a tenant claims for every tenant (or only unscoped, or
      // only tenant rows, when asked); a tenant's view only sees its own rows.
      if (this.#tenantId !== undefined) {
        if (!this.#mine(row)) continue;
      } else if (options?.unscoped && row.tenantId !== undefined) {
        continue;
      } else if (options?.tenants && row.tenantId === undefined) {
        continue;
      }
      if (row.status === 'active' && row.nextFireAt <= now) {
        due.push(row);
      }
    }
    due.sort((a, b) => a.nextFireAt - b.nextFireAt);
    const cap = limit ?? due.length;
    return due.slice(0, cap).map(cloneRow);
  }

  async updateSchedule(id: string, patch: ScheduleUpdate): Promise<Schedule> {
    const existing = this.db.schedules.get(this.#key(id));
    if (!existing) {
      throw new Error(`Schedule ${id} not found`);
    }
    const updated: Schedule = {
      ...existing,
      ...patch,
      target: patch.target !== undefined ? patch.target : existing.target,
      metadata: patch.metadata !== undefined ? patch.metadata : existing.metadata,
      updatedAt: Date.now(),
    };
    // A patch never moves a row between tenants; the key and the row's tenant stay in step.
    if (existing.tenantId === undefined) delete updated.tenantId;
    else updated.tenantId = existing.tenantId;
    const stored = clone(updated);
    this.db.schedules.set(this.#key(id), stored);
    return cloneRow(stored);
  }

  async updateScheduleNextFire(
    id: string,
    expectedNextFireAt: number,
    newNextFireAt: number,
    lastFireAt: number,
    lastRunId: string,
    newStatus?: ScheduleStatus,
  ): Promise<boolean> {
    const existing = this.db.schedules.get(this.#key(id));
    if (!existing) return false;
    if (existing.nextFireAt !== expectedNextFireAt) return false;
    if (existing.status !== 'active') return false;
    const stored: Schedule = {
      ...existing,
      nextFireAt: newNextFireAt,
      lastFireAt,
      lastRunId,
      ...(newStatus ? { status: newStatus } : {}),
      updatedAt: Date.now(),
    };
    this.db.schedules.set(this.#key(id), stored);
    return true;
  }

  async deleteSchedule(id: string): Promise<void> {
    this.db.schedules.delete(this.#key(id));
    for (let i = this.db.scheduleTriggers.length - 1; i >= 0; i--) {
      const trigger = this.db.scheduleTriggers[i]!;
      if (trigger.scheduleId === id && this.#mine(trigger)) {
        this.db.scheduleTriggers.splice(i, 1);
      }
    }
  }

  async recordTrigger(trigger: ScheduleTrigger): Promise<void> {
    const { tenantId: _ignored, ...rest } = trigger;
    const stored: ScheduleTrigger = {
      ...rest,
      ...(this.#tenantId === undefined ? {} : { tenantId: this.#tenantId }),
      id: trigger.id ?? globalThis.crypto.randomUUID(),
      triggerKind: trigger.triggerKind ?? 'schedule-fire',
    };
    this.db.scheduleTriggers.push(clone(stored));
  }

  async listTriggers(scheduleId: string, opts?: ScheduleTriggerListOptions): Promise<ScheduleTrigger[]> {
    let rows = this.db.scheduleTriggers.filter(f => f.scheduleId === scheduleId && this.#mine(f));
    if (opts?.fromActualFireAt != null) {
      rows = rows.filter(f => f.actualFireAt >= opts.fromActualFireAt!);
    }
    if (opts?.toActualFireAt != null) {
      rows = rows.filter(f => f.actualFireAt < opts.toActualFireAt!);
    }
    rows.sort((a, b) => b.actualFireAt - a.actualFireAt);
    if (opts?.limit != null) {
      rows = rows.slice(0, opts.limit);
    }
    return rows.map(clone);
  }
}
