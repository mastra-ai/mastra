import { useContext } from 'react';
import { Area, CartesianGrid, ComposedChart, Line, ReferenceLine, Tooltip } from 'recharts';
import type { DotItemDotProps } from 'recharts';
import { MetricsLineChartLegend } from './metrics-line-chart-legend';
import { MetricsLineChartTooltip } from './metrics-line-chart-tooltip';
import { ChartSkeleton } from '@/ds/components/ChartSkeleton';
import { CHART_CURSOR_PROPS, CHART_GRID_PROPS, CHART_TOOLTIP_PROPS, useChartSize } from '@/ds/primitives/chart-axes';
import type { ChartXLabels } from '@/ds/primitives/chart-axes';
import { Y_AXIS_WIDTH, compactNumber, dataMax, isWholeData, timeXAxis, valueYAxis } from '@/ds/primitives/chart-frame';
import type { ChartHeight } from '@/ds/primitives/chart-frame';
import { CHART_MARGIN, ChartHideYAxis } from '@/ds/primitives/chart-layout';
import { ChartPlot } from '@/ds/primitives/chart-plot';
import { ChartTooltipPosition } from '@/ds/primitives/chart-tooltip-position';
import { useChartDefsId } from '@/ds/primitives/use-chart-defs-id';
import { cn } from '@/lib/utils';

export type MetricsLineChartSeries = {
  dataKey: string;
  label: string;
  color: string;
  /** A secondary reading (e.g. an average next to counts): dashed, no fill under it. */
  dashed?: boolean;
  /** The series to read first (e.g. P95 among percentiles): a slightly heavier line. */
  emphasis?: boolean;
};

/** Line weight; an emphasised series adds half a pixel. */
const LINE_WIDTH = 1.75;
/** Opacity at the top of the fill under a line (it fades to nothing at the base). */
const AREA_OPACITY = 0.12;

/**
 * How the series draw.
 * - `default`: 1.75px lines over a fill.
 * - `thin`: 1.5px lines (emphasis included) over a fainter fill (40% of the default), for small
 *   cards in a grid.
 */
export type MetricsLineChartLineStyle = 'default' | 'thin';

const LINE_STYLES: Record<MetricsLineChartLineStyle, { width: number; emphasis: number; areaOpacity: number }> = {
  default: { width: LINE_WIDTH, emphasis: LINE_WIDTH + 0.5, areaOpacity: AREA_OPACITY },
  thin: { width: 1.5, emphasis: 1.5, areaOpacity: AREA_OPACITY * 0.4 },
};

/**
 * Fills fade out sideways over their first and last 24px, so they don't end in a hard vertical
 * edge where the line starts and stops. A mask sized to each fill's own box.
 */
const THIN_FILL_FADE = '[&_.recharts-area-area]:mask-x-from-[calc(100%-24px)]';
/**
 * A lone point draws no line at all, so it gets a dot. Lines bridge missing values unless
 * `showGaps` is set; then each point with no reading on either side gets one too.
 */
const SPARSE_POINTS = 1;

/** A reading the chart can plot: `null`, `undefined`, `NaN` and text are missing values. */
const isReading = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** A row's value at a data key, following dots into nested objects as Recharts does (`stats.p50`). */
function valueAt(row: Record<string, unknown>, key: string): unknown {
  if (key in row) return row[key];
  let value: unknown = row;
  for (const part of key.split('.')) {
    if (typeof value !== 'object' || value === null) return undefined;
    value = Reflect.get(value, part);
  }
  return value;
}

/** A point's reading as Recharts passes it: a value on a line, a `[base, value]` pair on an area. */
const readingOf = (value: unknown) => (Array.isArray(value) ? value[1] : value);

/**
 * A reading with none in the buckets either side of it: with gaps it draws no line, only a dot.
 * Reads the values Recharts resolved for the line, so nested data keys (`stats.p50`) work too.
 */
function isIsolated(values: readonly unknown[], index: number) {
  return isReading(values[index]) && !isReading(values[index - 1]) && !isReading(values[index + 1]);
}

// Jumps straight to the hovered point, with the dots and the tooltip.
function HoverLine({ points }: { points?: { x: number; y: number }[] }) {
  const [top, bottom] = points ?? [];
  if (!top || !bottom) return null;
  return (
    <line x1={top.x} x2={top.x} y1={top.y} y2={bottom.y} {...CHART_CURSOR_PROPS} className="pointer-events-none" />
  );
}

export type MetricsLineChartPointClickHandler = (point: Record<string, unknown>, seriesKey: string) => void;

export type MetricsLineChartProps = {
  data: Record<string, unknown>[];
  series: MetricsLineChartSeries[];
  /** Pixels, or `fill` to grow with the parent (a flex column, e.g. a card's content). */
  height?: ChartHeight;
  yDomain?: [number, number];
  /** Click on a series' active dot. */
  onPointClick?: MetricsLineChartPointClickHandler;
  /** Click anywhere on a bucket (e.g. to open its traces); the plot shows a pointer cursor. */
  onBucketClick?: (row: Record<string, unknown>, index: number) => void;
  /** Row field printed under the x-axis. */
  xKey?: string;
  /** Row field with the bucket's start time (ms), which places labels on round clock times. */
  timestampKey?: string;
  /** `auto` fits as many labels as the width allows; `edges` prints only the first and last. */
  xLabels?: ChartXLabels;
  /** Row field for the tooltip heading (e.g. a longer date); defaults to the x-axis label. */
  tooltipLabelKey?: string;
  /** Render a visible dot on every point. A series with a single point gets one anyway. */
  showDots?: boolean;
  /**
   * Break a series' line and fill where a row has no value for it (`null`, missing or `NaN`),
   * e.g. a quiet hour in a latency chart, instead of drawing straight across. A point with no
   * reading on either side gets a dot, so it stays visible. Off by default: lines bridge them.
   */
  showGaps?: boolean;
  /**
   * Point markers. `auto`: on a series' lone point (or every point with `showDots`). `hover`:
   * none at rest, only the hovered point's.
   */
  dots?: 'auto' | 'hover';
  /** Line weight and fill. `thin` suits small cards in a grid. */
  lineStyle?: MetricsLineChartLineStyle;
  /** Set to `false` to render `MetricsLineChartLegend` elsewhere, e.g. next to tabs. */
  showLegend?: boolean;
  /** Formats tooltip values (e.g. `ms`, `%`), and y-axis ticks unless `axisFormatter` is set. */
  valueFormatter?: (value: number) => string;
  /** Formats y-axis ticks, when they need a shorter form than the tooltip. */
  axisFormatter?: (value: number) => string;
  /**
   * Set to `false` to drop the y-axis labels and let the plot span the card. The gridlines stay
   * for relative scale; exact values come from the tooltip and the card's summary.
   */
  showYAxis?: boolean;
  /** Show a ghost of the chart while data loads, in the chart's own footprint. */
  isLoading?: boolean;
  /**
   * Vertical lines at buckets, e.g. where a billing period starts. `x` must be one of the data's
   * `xKey` values: the axis is categorical, so any other value draws nothing.
   */
  markers?: { x: string; label?: string }[];
  className?: string;
};

function labelSide(data: Record<string, unknown>[], xKey: string, x: string) {
  const index = data.findIndex(row => String(row[xKey]) === x);
  return index > (data.length - 1) / 2 ? 'insideTopRight' : 'insideTopLeft';
}

export function MetricsLineChart(props: MetricsLineChartProps) {
  const { data, series, height = 210, showLegend = true, isLoading = false, className } = props;
  const root = cn(height === 'fill' && 'flex min-h-0 flex-1 flex-col', className);
  // The legend stays while loading: it comes from the series, not the data.
  return (
    <div className={root}>
      {showLegend && <MetricsLineChartLegend series={series} className="mb-4" />}
      {isLoading ? <ChartSkeleton kind="line" height={height} /> : <LinePlot {...props} />}
    </div>
  );
}

/** The plot itself, once the data is in. */
function LinePlot({
  data,
  series,
  height = 210,
  yDomain,
  onPointClick,
  onBucketClick,
  xKey = 'time',
  timestampKey = 'tsMs',
  xLabels = 'auto',
  tooltipLabelKey,
  showDots = false,
  showGaps = false,
  dots = 'auto',
  lineStyle = 'default',
  valueFormatter,
  axisFormatter,
  showYAxis = true,
  markers = [],
}: MetricsLineChartProps) {
  const id = useChartDefsId();
  const { size, onResize, ref } = useChartSize();

  const format = valueFormatter ?? compactNumber.format;
  const isSparse = (key: string) => data.filter(row => typeof valueAt(row, key) === 'number').length <= SPARSE_POINTS;
  const hideYAxis = useContext(ChartHideYAxis);
  const withYAxis = showYAxis && !hideYAxis;
  const plotWidth = size.width - (withYAxis ? Y_AXIS_WIDTH : 0);
  const line = LINE_STYLES[lineStyle];
  const restDot = (s: MetricsLineChartSeries) => {
    if (dots !== 'auto') return false;
    const dot = { r: 3, fill: s.color, strokeWidth: 0 };
    if (showDots || isSparse(s.dataKey)) return dot;
    if (!showGaps) return false;
    // Only the points that gaps leave without a line get one.
    // Recharts passes each point's centre as `cx`/`cy`; its prop type leaves them out.
    return ({ cx, cy, index, points }: DotItemDotProps & { cx?: number; cy?: number }) =>
      isIsolated(
        points.map(point => readingOf(point.value)),
        index,
      ) ? (
        <circle key={index} cx={cx} cy={cy} {...dot} data-slot="chart-isolated-dot" />
      ) : null;
  };
  const activeDot = (s: MetricsLineChartSeries) => ({
    r: 3.5,
    fill: s.color,
    stroke: 'var(--background)',
    strokeWidth: 2,
    ...(onPointClick && {
      style: { cursor: 'pointer' },
      onClick: (_: unknown, payload: unknown) => {
        // Recharts passes the dot's props; the hovered row is under `payload`.
        if (isRecord(payload) && isRecord(payload.payload)) onPointClick(payload.payload, s.dataKey);
      },
    }),
  });

  return (
    <ChartPlot
      height={height}
      plotRef={ref}
      onResize={onResize}
      clickable={!!onBucketClick}
      className={cn(lineStyle === 'thin' && THIN_FILL_FADE)}
    >
      <ComposedChart
        data={data}
        margin={CHART_MARGIN}
        onClick={state => {
          const i = state?.activeTooltipIndex;
          const row = i === undefined || i === null ? undefined : data[Number(i)];
          if (onBucketClick && row) onBucketClick(row, Number(i));
        }}
      >
        <defs>
          {series.map((s, i) => (
            <linearGradient key={s.dataKey} id={`${id}-area-${i}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={s.color} stopOpacity={line.areaOpacity} />
              <stop offset="95%" stopColor={s.color} stopOpacity={0} />
            </linearGradient>
          ))}
        </defs>
        <CartesianGrid {...CHART_GRID_PROPS} />
        {timeXAxis({ data, xKey, timestampKey, xLabels, plotWidth })}
        {valueYAxis({
          show: withYAxis,
          size,
          formatter: axisFormatter ?? format,
          domain: yDomain,
          max: dataMax(
            data,
            series.map(s => s.dataKey),
          ),
          integer: isWholeData(
            data,
            series.map(s => s.dataKey),
          ),
        })}
        {markers.map(m => (
          <ReferenceLine
            key={m.x}
            x={m.x}
            stroke="var(--border-strong)"
            strokeDasharray="3 3"
            label={
              m.label
                ? {
                    value: m.label,
                    position: labelSide(data, xKey, m.x),
                    fill: 'var(--muted-foreground)',
                    fontSize: 11,
                  }
                : undefined
            }
          />
        ))}
        <Tooltip
          {...CHART_TOOLTIP_PROPS}
          content={
            <ChartTooltipPosition>
              <MetricsLineChartTooltip formatValue={format} labelKey={tooltipLabelKey} />
            </ChartTooltipPosition>
          }
          cursor={<HoverLine />}
        />
        {series.map((s, i) => {
          const common = {
            type: 'monotone' as const,
            dataKey: s.dataKey,
            name: s.label,
            stroke: s.color,
            strokeWidth: s.emphasis ? line.emphasis : line.width,
            strokeDasharray: s.dashed ? '4 3' : undefined,
            dot: restDot(s),
            activeDot: activeDot(s),
            isAnimationActive: false,
            connectNulls: !showGaps,
          };
          return s.dashed ? (
            <Line key={s.dataKey} {...common} />
          ) : (
            <Area key={s.dataKey} {...common} fill={`url(#${id}-area-${i})`} fillOpacity={1} />
          );
        })}
      </ComposedChart>
    </ChartPlot>
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
