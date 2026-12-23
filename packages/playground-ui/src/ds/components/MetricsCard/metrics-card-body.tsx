import type { ReactNode } from 'react';
import { metricsCardStaleStyles } from './metrics-card-root';
import { cn } from '@/lib/utils';

/**
 * The chart (or list) under the card's toolbar, in `MetricsCard.Content`: a column its content fills,
 * which dims while the card is `stale` (the toolbar beside it stays). Give it its height with
 * `className`, e.g. `flex-1` to fill the card or `min-h-60` for a floor. Optional: a chart with no
 * toolbar can sit straight in `MetricsCard.Content`.
 */
export function MetricsCardBody({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('relative flex min-h-0 min-w-0 flex-col', metricsCardStaleStyles, className)}>{children}</div>
  );
}
