import type { ReactNode } from 'react';
import { Card } from '@/ds/components/Card';
import { cn } from '@/lib/utils';

/**
 * One column the card's width, so content wider than the card (a table) scrolls inside `MetricsCard.Content`
 * instead of widening the card. A chart that is loading or has nothing to show (`[data-chart-empty]`) keeps its
 * legend's room but hides the legend.
 */
const metricsCardRootStyles = [
  'group/metrics-card relative grid flex-1 grid-cols-1 grid-rows-[auto_1fr] gap-4 px-4 py-3',
  // An empty chart's message centers on the whole card, not on the plot under its title, and spans its content.
  '[&_[data-slot=chart-empty-message]]:inset-x-4',
  '[&:has([data-slot=chart-skeleton])_[data-slot=chart-legend]]:invisible',
  '[&:has([data-chart-empty])_[data-slot=chart-legend]]:invisible',
] as const;

/**
 * What a part of a `stale` card wears (`MetricsCard.Headline`, `MetricsCard.Total`, `MetricsCard.Body`):
 * it dims, fading only where motion is welcome. The root is a `group/metrics-card` that carries `data-stale`.
 */
/** The room a card keeps when it lays itself out in a wrapping row. */
const metricsCardMinSize = 'min-h-72 min-w-80 2xl:min-w-120 md:min-w-88 lg:min-w-sm xl:min-w-104';

export const metricsCardStaleStyles =
  'motion-safe:transition-opacity motion-safe:duration-normal group-data-stale/metrics-card:opacity-50';

export function MetricsCardRoot({
  children,
  className,
  stale = false,
  fill = false,
}: {
  children: ReactNode;
  className?: string;
  /**
   * The card takes the size its grid cell gives it (a dashboard, a metrics grid), so it keeps no minimum of its own.
   * Without it the card keeps the room it needs in a wrapping row.
   */
  fill?: boolean;
  /**
   * The data on show is out of date while a new range or filter loads: the headline, the total and
   * the body dim until it arrives. The title, actions and toolbar stay. Also marks the card busy.
   */
  stale?: boolean;
}) {
  return (
    <Card
      className={cn(...metricsCardRootStyles, !fill && metricsCardMinSize, className)}
      aria-busy={stale || undefined}
      data-stale={stale || undefined}
    >
      {children}
    </Card>
  );
}
