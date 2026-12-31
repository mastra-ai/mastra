import type { Schedule, SchedulesStorage } from '../../storage/domains/schedules/base';
import { computeNextFire } from './cron';

/**
 * Deterministic per occurrence. Unscoped rows keep `sched_<id>_<fireAt>`; a
 * tenant's row adds its encoded tenant so equal ids in two tenants never share
 * a run id.
 */
export function scheduleRunId(schedule: Pick<Schedule, 'id' | 'nextFireAt' | 'tenantId'>): string {
  if (schedule.tenantId === undefined) return `sched_${schedule.id}_${schedule.nextFireAt}`;
  return `sched@${encodeURIComponent(schedule.tenantId)}/${schedule.id}_${schedule.nextFireAt}`;
}

export interface ClaimedScheduleFire {
  schedule: Schedule;
  /** Deterministic per occurrence, so every process derives the same id. */
  runId: string;
  actualFireAt: number;
}

/**
 * Claim one occurrence of a due schedule: advance `nextFireAt` with a
 * compare-and-swap so only one caller across processes wins it. Returns
 * undefined when another caller won, or the row was paused or changed.
 * Throws when the cron can't produce a next fire time.
 */
export async function claimScheduleFire({
  store,
  schedule,
  now,
}: {
  store: SchedulesStorage;
  schedule: Schedule;
  now: number;
}): Promise<ClaimedScheduleFire | undefined> {
  const { nextFireAt, completed } = computeNextFire(schedule, now);
  const runId = scheduleRunId(schedule);
  // A tenant's row is only addressable through that tenant's view.
  const owner = schedule.tenantId === undefined ? store : store.forTenant(schedule.tenantId);
  const claimed = await owner.updateScheduleNextFire(
    schedule.id,
    schedule.nextFireAt,
    nextFireAt,
    now,
    runId,
    completed ? 'completed' : undefined,
  );
  return claimed ? { schedule, runId, actualFireAt: now } : undefined;
}

export interface DueScheduleFire {
  schedule: Schedule;
  /** Deterministic per occurrence; use it to name or dedupe the dispatched work. */
  runId: string;
  scheduledFireAt: number;
}

/**
 * One scheduler tick without a timer. Lists due tenant schedules (of every
 * tenant on the root store, or one tenant's on its view), hands each
 * occurrence to `dispatch`, and only then advances the row. Schedules without
 * a tenant belong to the in-process `Scheduler` and are never touched here, so
 * one occurrence is never fired by both. A failed dispatch leaves the row due for the next tick; a
 * crash after dispatch re-dispatches the same `runId` next tick, so `dispatch`
 * must be idempotent on it (e.g. a named queue task). Hosts that drive ticks
 * from outside the process (a cron job calling an HTTP route) call this.
 * `onError` receives every failed occurrence; a failing dispatch stays due and
 * fails again each tick, so log or alert on it.
 * Returns the occurrences this tick dispatched and advanced.
 */
export async function runScheduleTick({
  store,
  now,
  limit,
  dispatch,
  onError,
}: {
  store: SchedulesStorage;
  now: number;
  limit?: number;
  dispatch: (fire: DueScheduleFire) => Promise<void>;
  onError: (error: unknown, schedule: Schedule) => void;
}): Promise<DueScheduleFire[]> {
  // Stores without tenant views ignore `tenants`, so rows without a tenant are dropped here too:
  // those belong to the in-process Scheduler.
  const due = (await store.listDueSchedules(now, limit, { tenants: true })).filter(
    schedule => schedule.tenantId !== undefined,
  );
  const fired: DueScheduleFire[] = [];
  for (const schedule of due) {
    try {
      const fire = {
        schedule,
        runId: scheduleRunId(schedule),
        scheduledFireAt: schedule.nextFireAt,
      };
      // Validate the cron before dispatching so a broken row isn't fired every tick.
      computeNextFire(schedule, now);
      await dispatch(fire);
      if (await claimScheduleFire({ store, schedule, now })) fired.push(fire);
    } catch (error) {
      onError(error, schedule);
    }
  }
  return fired;
}
