import { activityStart, activityWindows, HOURS_PER_SLOT } from '@internal/factory-contract';
import type { WorkItemActivityResponse } from '@mastra/client-js';
import type { RunStarts } from '@mastra/react/hooks/factory';

import type { Activity, ActivityCounts, ActivityKind, ActivityPeriod, ActivitySlot } from './activity-model';

export { activityStart } from '@internal/factory-contract';

function noCounts(): ActivityCounts {
  return { cameIn: 0, ran: 0, shipped: 0 };
}

/** The period a read fetches for `period`: Today reads the week's answer, so narrowing fetches nothing. */
export function activityDepth(period: ActivityPeriod): 'week' | 'month' {
  return period === 'month' ? 'month' : 'week';
}

export function periodActivity({
  period,
  now,
  cardTimes,
  runStarts,
}: {
  period: ActivityPeriod;
  now: number;
  /** When cards were created, and when the completed ones entered their board's completed phase. */
  cardTimes: Pick<WorkItemActivityResponse, 'createdAt' | 'doneAt' | 'buckets'>;
  runStarts: RunStarts;
}): Activity {
  const from = activityStart(period, now);
  const slots: ActivitySlot[] = activityWindows(period, now).map(({ start, end }) => ({
    start,
    end,
    counts: noCounts(),
    ranComplete: Math.max(start, from) > runStarts.completeAfter,
  }));
  const totals = noCounts();
  function add(time: number, kind: ActivityKind, count: number) {
    if (time < from || !count) return;
    const slot = slots.findLast(candidate => candidate.start <= Math.min(time, now));
    if (!slot) return;
    slot.counts[kind] += count;
    totals[kind] += count;
  }
  if (cardTimes.buckets) {
    for (const { start, cameIn, ran, shipped } of cardTimes.buckets) {
      add(start, 'cameIn', cameIn);
      add(start, 'ran', ran ?? 0);
      add(start, 'shipped', shipped);
    }
  } else {
    for (const at of cardTimes.createdAt) add(Date.parse(at), 'cameIn', 1);
    for (const at of cardTimes.doneAt) add(Date.parse(at), 'shipped', 1);
    for (const at of runStarts.starts) add(at, 'ran', 1);
  }
  return {
    hoursPerSlot: HOURS_PER_SLOT[period],
    slots,
    totals,
    ranComplete: from > runStarts.completeAfter,
  };
}
