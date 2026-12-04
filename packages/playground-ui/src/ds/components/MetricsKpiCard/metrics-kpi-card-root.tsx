import type { ReactNode } from 'react';
import { Card, CardContent } from '@/ds/components/Card';
import { titleGap } from '@/ds/primitives/stack';
import { cn } from '@/lib/utils';

export type MetricsKpiCardRootProps = {
  children: ReactNode;
  className?: string;
  /** The reading is loading or being replaced. */
  busy?: boolean;
  /**
   * The reading on show is out of date while a new one loads (a new range or filter): the value row
   * and the footer dim until it arrives, and the label stays. Also marks the card busy.
   */
  stale?: boolean;
};

/**
 * What a part of a `stale` KPI card wears: it dims, fading only where motion is welcome. The root is
 * a `group/metrics-kpi-card` that carries `data-stale`.
 */
export const metricsKpiCardStaleStyles =
  'motion-safe:transition-opacity motion-safe:duration-normal group-data-stale/metrics-kpi-card:opacity-50';

export function MetricsKpiCardRoot({ children, className, busy, stale = false }: MetricsKpiCardRootProps) {
  return (
    <Card
      className={cn('group/metrics-kpi-card min-w-72 flex-1', className)}
      aria-busy={busy || stale || undefined}
      data-stale={stale || undefined}
    >
      {/* The label sits over its reading like any title over its value; the footer adds its own hairline. */}
      <CardContent className={titleGap}>{children}</CardContent>
    </Card>
  );
}
