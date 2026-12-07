import { useMemo } from 'react';
import type { ReactNode } from 'react';
import type { HistogramBucket } from '../lib/histogram-buckets';
import { BUCKET_AXIS } from '@/domains/metrics/lib/chart-axis';
import { CHART_COLORS } from '@/domains/metrics/lib/chart-colors';
import { formatCount } from '@/domains/metrics/lib/chart-format';
import { MetricsStackedBarChart } from '@/ds/components/MetricsStackedBarChart';
import { Skeleton } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import type { DragSelectionRange } from '@/ds/primitives/charts/drag-selection';

/** A thin strip: about 34px of bars above the time axis, so the list keeps its vertical space. */
const CHART_HEIGHT = 64;
/** A neutral surface tint, so the volume stays in the background and only errors carry color. */
const VOLUME_COLOR = 'var(--fill-strong)';
/** Up to 90 bars share the width; the cap only matters for short custom windows with few bars. */
const MAX_BAR_SIZE = 40;
const ERRORS_SERIES = { dataKey: 'errors', label: 'Errors', color: CHART_COLORS.error };

export type ObservabilityHistogramProps = {
  /** Accessible name of the chart region, e.g. "Traces over time". */
  label: string;
  /** Series and total label for non-error rows, e.g. "Traces". */
  resourceLabel: string;
  /**
   * The counts the host loaded. While it loads the first ones, it renders `ObservabilityHistogramSkeleton`
   * instead; while it loads newer ones, it wraps the previous chart in `ObservabilityHistogramUpdating`.
   */
  buckets: HistogramBucket[];
  /** Dragging across bars, or clicking one, reports the first and last selected bar; turn it into a window with `zoomWindow`. */
  onZoom?: (range: DragSelectionRange) => void;
};

/**
 * A compact, full-width stacked bar strip of non-error and error counts over the list's time
 * range. Per-bucket values live in the tooltip; the totals are announced to assistive tech only.
 */
export function ObservabilityHistogram({ label, resourceLabel, buckets, onZoom }: ObservabilityHistogramProps) {
  const series = useMemo(
    () => [{ dataKey: 'ok', label: resourceLabel, color: VOLUME_COLOR }, ERRORS_SERIES],
    [resourceLabel],
  );
  let ok = 0;
  let errors = 0;
  for (const bucket of buckets) {
    ok += bucket.ok;
    errors += bucket.errors;
  }

  return (
    <section aria-label={label} className="shrink-0">
      <span className="sr-only">
        {formatCount(ok + errors)} {resourceLabel.toLowerCase()}, {formatCount(errors)} errors
      </span>
      <MetricsStackedBarChart
        data={buckets}
        series={series}
        height={CHART_HEIGHT}
        showYAxis={false}
        showLegend={false}
        maxBarSize={MAX_BAR_SIZE}
        valueFormatter={formatCount}
        onZoom={onZoom}
        onBucketClick={onZoom ? (_row, index) => onZoom({ start: index, end: index }) : undefined}
        {...BUCKET_AXIS}
      />
    </section>
  );
}

export type ObservabilityHistogramStateProps = Pick<ObservabilityHistogramProps, 'label'>;

/** The chart strip while the host loads the counts: same height, so the list does not move when they land. */
export function ObservabilityHistogramSkeleton({ label }: ObservabilityHistogramStateProps) {
  return (
    <section aria-label={label} aria-busy className="shrink-0">
      <Skeleton shape="box" className="w-full" style={{ height: CHART_HEIGHT }} />
    </section>
  );
}

/** The chart strip when the counts failed to load. */
export function ObservabilityHistogramError({ label }: ObservabilityHistogramStateProps) {
  return (
    <section aria-label={label} className="shrink-0">
      <div className="flex items-center justify-center" style={{ height: CHART_HEIGHT }}>
        <Txt variant="caption" tone="muted">
          Couldn't load the chart.
        </Txt>
      </div>
    </section>
  );
}

/** Dims the previous chart while the host loads the counts of a new selection, and marks it busy. */
export function ObservabilityHistogramUpdating({ children }: { children: ReactNode }) {
  return (
    <div aria-busy="true" className="opacity-50 transition-opacity duration-200">
      {children}
    </div>
  );
}
