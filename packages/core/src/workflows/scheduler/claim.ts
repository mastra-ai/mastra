import type { Schedule, SchedulesStorage } from '../../storage/domains/schedules/base';
import { computeNextFire } from './cron';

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
  const runId = `sched_${schedule.id}_${schedule.nextFireAt}`;
  const claimed = await store.updateScheduleNextFire(
    schedule.id,
    schedule.nextFireAt,
    nextFireAt,
    now,
    runId,
    completed ? 'completed' : undefined,
  );
  return claimed ? { schedule, runId, actualFireAt: now } : undefined;
}

/**
 * One scheduler tick without a timer: list due schedules and claim each.
 * Hosts that drive ticks from outside the process (a cron job calling an
 * HTTP route) use this in place of `Scheduler`'s loop. Rows whose claim
 * throws are reported through `onError` and skipped.
 */
export async function claimDueSchedules({
  store,
  now,
  limit,
  onError,
}: {
  store: SchedulesStorage;
  now: number;
  limit?: number;
  onError?: (error: unknown, schedule: Schedule) => void;
}): Promise<ClaimedScheduleFire[]> {
  const due = await store.listDueSchedules(now, limit);
  const claimed: ClaimedScheduleFire[] = [];
  for (const schedule of due) {
    try {
      const fire = await claimScheduleFire({ store, schedule, now });
      if (fire) claimed.push(fire);
    } catch (error) {
      onError?.(error, schedule);
    }
  }
  return claimed;
}
