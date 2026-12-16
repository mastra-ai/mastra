/** Local boundaries shared by the read and the chart, including days when clocks change. */
export const PERIOD_DAYS = { week: 7, month: 30 } as const;
export type ActivityPeriod = 'today' | keyof typeof PERIOD_DAYS;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const HOURS_PER_SLOT: Record<ActivityPeriod, number> = { today: 1, week: 4, month: 24 };

export function activityStart(period: ActivityPeriod, now: number): number {
  if (period !== 'today') return now - PERIOD_DAYS[period] * DAY_MS;
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  return midnight.getTime();
}

function localHour(day: Date, daysLater: number, hour: number): number {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + daysLater, hour).getTime();
}

export function activityWindows(period: ActivityPeriod, now: number) {
  const from = activityStart(period, now);
  const slots: { start: number; end: number }[] = [];
  if (period === 'today') {
    for (let start = from; start <= now; start += HOUR_MS) {
      slots.push({ start, end: start + HOUR_MS });
    }
    return slots;
  }
  const hoursPerSlot = HOURS_PER_SLOT[period];
  const firstDay = new Date(from);
  for (let day = 0; ; day += 1) {
    for (let hour = 0; hour < 24; hour += hoursPerSlot) {
      const start = localHour(firstDay, day, hour);
      if (start > now) return slots;
      const end = localHour(firstDay, day, hour + hoursPerSlot);
      if (end > from) slots.push({ start, end });
    }
  }
}

export function activityBucketStarts(depth: keyof typeof PERIOD_DAYS, now: number): number[] {
  const from = activityStart(depth, now);
  const starts = new Set([from]);
  for (const { start } of activityWindows(depth, now)) {
    if (start > from) starts.add(start);
  }
  // Narrowing the week to Today needs every local hour, without another request.
  if (depth === 'week') {
    for (const { start } of activityWindows('today', now)) starts.add(start);
  }
  return [...starts].sort((a, b) => a - b);
}
