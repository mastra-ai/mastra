import type { ScheduleResponse } from '@mastra/client-js';
import { Cron } from 'croner';

/** An agent schedule, as `GET /schedules` returns it. */
export type AgentSchedule = Extract<ScheduleResponse, { agentId: string }>;

export const SCHEDULE_PRESETS = [
  { cron: '0 * * * *', label: 'Every hour' },
  { cron: '0 */4 * * *', label: 'Every 4 hours' },
  { cron: '0 9 * * *', label: 'Every day at 9:00' },
  { cron: '0 9 * * 1-5', label: 'Weekdays at 9:00' },
] as const;

/** A preset's name, else the cron itself. */
export function cadenceLabel(cron: string) {
  return SCHEDULE_PRESETS.find(preset => preset.cron === cron)?.label ?? `Cron ${cron}`;
}

/** The next `count` runs of a cron after `from` and before `until`; none when the cron doesn't parse. */
export function nextCronRuns(cron: string, timezone: string | undefined, count: number, from: Date, until = Infinity) {
  try {
    return new Cron(cron, { timezone, paused: true }).nextRuns(count, from).filter(run => run.getTime() < until);
  } catch {
    return [];
  }
}

/** A run time, short: `Thu, Jan 1, 4:00 AM`. */
export const formatRunTime = (date: Date, timezone?: string) =>
  date.toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: timezone,
  });

/** What to show about a schedule's timing, one fact each: cadence, zone, next run, end. */
export function scheduleFacts(schedule: Pick<AgentSchedule, 'cron' | 'timezone' | 'nextFireAt' | 'endAt' | 'status'>) {
  const next = schedule.status === 'active' ? new Date(schedule.nextFireAt) : undefined;
  if (!schedule.cron) return next ? ['Once', formatRunTime(next)] : ['Once'];
  const facts = [cadenceLabel(schedule.cron), schedule.timezone ?? 'UTC'];
  if (next) facts.push(`Next ${formatRunTime(next, schedule.timezone)}`);
  if (schedule.endAt) facts.push(`Until ${new Date(schedule.endAt).toLocaleDateString()}`);
  return facts;
}
