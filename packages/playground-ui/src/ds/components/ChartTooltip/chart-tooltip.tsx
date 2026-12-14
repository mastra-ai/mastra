import type { ComponentPropsWithoutRef } from 'react';

import { overlaySurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

export type ChartTooltipProps = ComponentPropsWithoutRef<'div'> & {
  /**
   * `readout` (default): a block of values for what is hovered. `label`: one line naming a single mark (a
   * lifeline point), with tighter padding, kept on one line, its figures held still.
   */
  variant?: 'readout' | 'label';
};

const variantStyles = {
  readout: 'px-3 py-2',
  label: 'px-2 py-1 whitespace-nowrap tabular-nums',
};

/**
 * The floating readout a chart shows on hover — scatter points, line series,
 * sankey nodes, lifeline markers.
 *
 * It is a raised surface, so it carries no border of its own: the rim lives in
 * the `shadow-overlay` utility. Call sites pass only what is genuinely local — positioning
 * and sizing — never background, border or shadow.
 */
export function ChartTooltip({ className, variant = 'readout', ...props }: ChartTooltipProps) {
  return (
    <div
      data-slot="chart-tooltip"
      className={cn(overlaySurfaceStyle, 'rounded-lg text-caption text-foreground', variantStyles[variant], className)}
      {...props}
    />
  );
}
