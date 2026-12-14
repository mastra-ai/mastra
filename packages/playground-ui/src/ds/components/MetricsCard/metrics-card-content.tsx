import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * What the card shows.
 *
 * - `default`: scrolls sideways only (wide tables). Vertical overflow is hidden: a chart filling a
 *   card with a fractional height rounds 1px past it, which otherwise turns the content into a scroll
 *   box. Tables inside a card drop the last row's border: the card edge already closes them.
 * - `chart`: a chart under what sits over it (a toolbar, a legend), stacked as blocks of the card.
 *   Nothing is clipped, so the chart's tooltip and hover marks can leave its box.
 */
export type MetricsCardContentVariant = 'default' | 'chart';

const variantStyles: Record<MetricsCardContentVariant, string> = {
  default: 'overflow-x-auto overflow-y-hidden [&_tbody>tr:last-child]:border-b-0',
  chart: 'flex flex-col gap-4',
};

export function MetricsCardContent({
  children,
  className,
  variant = 'default',
}: {
  children: ReactNode;
  className?: string;
  /** `chart` stacks a chart under its toolbar or legend and clips nothing; see `MetricsCardContentVariant`. */
  variant?: MetricsCardContentVariant;
}) {
  return <div className={cn(variantStyles[variant], className)}>{children}</div>;
}
