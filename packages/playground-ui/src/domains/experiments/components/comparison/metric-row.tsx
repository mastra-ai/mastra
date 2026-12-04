'use client';

import type { ComparisonMetric } from './comparison-metric-list';
import { ScoreDelta } from './score-delta';
import { cn } from '@/utils/cn';

export interface MetricRowProps {
  metric: ComparisonMetric;
  /** Adds the trend column; set when any row of the list carries a delta. */
  withTrend?: boolean;
}

/** One line of a metric list: its key, its value, and its trend when the list shows trends. */
export function MetricRow({ metric, withTrend = false }: MetricRowProps) {
  const { icon, label, value, delta, formatDelta, rawValue, higherIsBetter, emphasis } = metric;
  return (
    <>
      <dt className="flex min-w-0 items-center gap-1.5 text-body-sm text-muted-foreground [&>svg]:size-icon-sm [&>svg]:shrink-0">
        {icon}
        {label}
      </dt>
      <dd
        className={cn(
          'flex min-w-0 justify-end text-right text-foreground tabular-nums',
          emphasis ? 'text-heading font-semibold' : 'text-body-sm',
        )}
      >
        {value}
      </dd>
      {withTrend && (
        <dd className="flex justify-end text-body-sm">
          {delta != null && (
            <ScoreDelta
              delta={delta}
              format={formatDelta}
              higherIsBetter={higherIsBetter}
              baseline={rawValue != null ? rawValue - delta : undefined}
            />
          )}
        </dd>
      )}
    </>
  );
}
