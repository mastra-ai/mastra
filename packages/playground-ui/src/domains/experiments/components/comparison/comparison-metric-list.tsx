'use client';

import type { ReactNode } from 'react';
import { ScoreDelta } from './score-delta';
import { useLinkComponent } from '@/lib/framework';
import { cn } from '@/utils/cn';

/** One measurable line: its value, and its trend against the baseline on contenders. */
export interface ComparisonMetric {
  id: string;
  /** Visual landmark in front of the key. */
  icon: ReactNode;
  label: ReactNode;
  value: ReactNode;
  /** Difference against the baseline. Null on the baseline, on descriptive lines, or when either side is unknown. */
  delta: number | null;
  formatDelta?: (absDelta: number) => string;
  /** Numeric value of this line. With a delta, it yields the baseline so the trend reads as a percentage. */
  rawValue?: number | null;
  higherIsBetter?: boolean;
  /** Renders the value larger and bolder, for the figures users compare first. */
  emphasis?: boolean;
}

/** Scorer key: links out to the scorer page. */
export function ScorerLabel({ scorerId }: { scorerId: string }) {
  const { Link, paths } = useLinkComponent();
  return (
    <Link
      href={paths.scorerLink(scorerId)}
      aria-label={`Open ${scorerId}`}
      className="min-w-0 truncate hover:text-foreground hover:underline"
    >
      {scorerId}
    </Link>
  );
}

const metricListClass = 'grid auto-rows-[minmax(1.5rem,auto)] items-center gap-x-4 gap-y-1';

/** A key/value list of figures without trends, built from `MetricRow` children. */
export function MetricList({ children }: { children: ReactNode }) {
  return <dl className={cn(metricListClass, 'grid-cols-[minmax(0,1fr)_auto]')}>{children}</dl>;
}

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

/**
 * Key/value list of measurable figures. Values are the standout data of the page, so they
 * read bright; contenders get a trend against the baseline next to each value.
 */
export function ComparisonMetricList({ metrics }: { metrics: ComparisonMetric[] }) {
  if (metrics.length === 0) return null;

  const hasTrend = metrics.some(metric => metric.delta != null);

  return (
    <dl
      className={cn(
        metricListClass,
        hasTrend ? 'grid-cols-[minmax(0,1fr)_auto_auto]' : 'grid-cols-[minmax(0,1fr)_auto]',
      )}
    >
      {metrics.map(metric => (
        <MetricRow key={metric.id} metric={metric} withTrend={hasTrend} />
      ))}
    </dl>
  );
}
