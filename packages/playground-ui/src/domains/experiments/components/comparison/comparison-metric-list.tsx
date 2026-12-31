'use client';

import type { ReactNode } from 'react';
import { MetricRow } from './metric-row';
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

export const metricListClass = 'grid auto-rows-[minmax(1.5rem,auto)] items-center gap-x-4 gap-y-1';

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
