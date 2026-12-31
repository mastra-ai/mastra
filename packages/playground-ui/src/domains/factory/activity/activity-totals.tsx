import { ACTIVITY_KINDS, totalOf } from './activity-format';
import type { ActivityCounts, RunsState } from './activity-model';

import { Txt } from '@/ds/components/Txt';
import { Icon } from '@/ds/icons/Icon';
import { cn } from '@/utils/cn';

export function ActivityTotals({
  totals,
  runs,
  swatches,
}: {
  totals: ActivityCounts;
  runs: RunsState;
  swatches: boolean;
}) {
  return (
    <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
      {ACTIVITY_KINDS.map(({ kind, icon: KindIcon, tone }) => {
        const { count, noun } = totalOf(kind, totals, runs);
        return (
          <span key={kind} className="inline-flex items-center gap-1.5">
            <span
              aria-hidden
              className={cn(
                'h-2 rounded-[1px] bg-foreground transition-[width,margin,opacity] duration-slow ease-out-custom motion-reduce:transition-none',
                swatches ? ['w-2', tone] : '-mr-1.5 w-0 opacity-0',
              )}
            />
            <Icon size="xs" tone="muted" aria-hidden>
              <KindIcon />
            </Icon>
            <Txt as="span" variant="body-sm" tone="muted" numeric>
              <span className="text-foreground">{count}</span> {noun}
            </Txt>
          </span>
        );
      })}
    </span>
  );
}
