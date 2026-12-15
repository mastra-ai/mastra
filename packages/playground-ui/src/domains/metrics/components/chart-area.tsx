import type { ReactNode } from 'react';
import { Txt } from '@/ds/components/Txt';
import { CHART_MARGIN, ChartHideYAxis, X_AXIS_HEIGHT } from '@/ds/primitives/chart-layout';
import { cn } from '@/lib/utils';

export type ChartAreaProps = {
  /** No data in the range: the chart keeps its footprint and dates, under a "No data" message. */
  isEmpty?: boolean;
  /**
   * Only for a reason other than an empty range, e.g. a preview that can't run yet. An empty range
   * keeps the shared "No data in this range", so every empty chart reads the same.
   */
  emptyMessage?: string;
  children: ReactNode;
};

/**
 * A card's chart or list, filling the card body. Every empty chart looks the same: the chart keeps
 * its footprint but is hidden (its dates stay), under three rulers and one message; the card's
 * title already says what's missing. The chart and the rulers share one grid cell.
 */
export function ChartArea({ isEmpty = false, emptyMessage = 'No data in this range', children }: ChartAreaProps) {
  return (
    <div
      className="grid min-h-0 flex-1 grid-cols-1 grid-rows-1 *:col-start-1 *:row-start-1"
      data-chart-empty={isEmpty || undefined}
    >
      <div className={cn('flex min-h-0 flex-col', isEmpty && 'invisible [&_.recharts-xAxis-tick-labels]:visible')}>
        {/* Without the y-axis, the first and last dates sit at the card's edges. */}
        <ChartHideYAxis.Provider value={isEmpty}>{children}</ChartHideYAxis.Provider>
      </div>
      {isEmpty && <ChartEmpty message={emptyMessage} />}
    </div>
  );
}

/** A dashed ruler, drawn like the charts' grid lines. */
function Ruler({ className }: { className?: string }) {
  return (
    <div
      aria-hidden
      className={cn(
        'h-px bg-[linear-gradient(to_right,var(--border)_3px,transparent_3px)] bg-size-[6px_1px] opacity-50',
        className,
      )}
    />
  );
}

/**
 * Full-width rulers at the plot's top and bottom, and the message on a third. The message is centered on
 * the nearest positioned box: in a `MetricsCard`, the card itself, so it sits at the card's middle rather than the
 * plot's, which starts under the card's title.
 */
function ChartEmpty({ message }: { message: string }) {
  return (
    <div
      className="flex flex-col justify-between"
      style={{
        paddingTop: CHART_MARGIN.top,
        paddingBottom: X_AXIS_HEIGHT,
      }}
    >
      <Ruler />
      <div
        data-slot="chart-empty-message"
        className="absolute inset-x-0 top-1/2 flex -translate-y-1/2 items-center gap-3"
      >
        <Ruler className="flex-1" />
        <Txt as="span" variant="body-sm" tone="muted" align="center" wrap="balance" className="max-w-[70%]">
          {message}
        </Txt>
        <Ruler className="flex-1" />
      </div>
      <Ruler />
    </div>
  );
}
