import { createContext, useContext } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { Area, ComposedChart, ReferenceLine, Scatter, Tooltip, XAxis, YAxis } from 'recharts';
import {
  getTimelineTicks,
  getTimelineTrackDomain,
  isInTimelineDomain,
  placeTimelineEvents,
} from './timeline-chart-utils';
import type { TimelineChartEvent, TimelineChartPoint, TimelineChartTrackRow } from './timeline-chart-utils';
import { ChartTooltip } from '@/ds/components/ChartTooltip';
import { Txt } from '@/ds/components/Txt';
import { CHART_CURSOR_PROPS, CHART_TOOLTIP_PROPS } from '@/ds/primitives/chart-axes';
import { ChartPlot } from '@/ds/primitives/chart-plot';
import { ChartTooltipPosition } from '@/ds/primitives/chart-tooltip-position';
import { useChartDefsId } from '@/ds/primitives/use-chart-defs-id';
import { cn } from '@/lib/utils';
import { formatDate } from '@/utils/date-format';

/** Tracks are short, so their fill starts stronger than a full-size line chart's. */
const AREA_OPACITY = 0.3;
const LINE_WIDTH = 1.5;
const EVENT_RADIUS = 3.5;
const TICK_WIDTH = 3;
/** Room around a marker that still takes the pointer, so small marks are easy to hit. */
const HIT_SLOP = 5;
const TRACK_MARGIN = { top: 4, right: 0, bottom: 0, left: 0 };

type TimelineChartContextValue = {
  domain: [number, number];
  formatTime: (time: number) => string;
};

const TimelineChartContext = createContext<TimelineChartContextValue | undefined>(undefined);

function useTimelineChart() {
  const context = useContext(TimelineChartContext);
  if (!context) throw new Error('TimelineChart parts must be used within TimelineChart');
  return context;
}

const defaultFormatTime = (time: number) => formatDate(time, 'time-seconds') ?? '';

export type TimelineChartProps = {
  /** The visible time range (ms). Zoom by passing a narrower range; tracks clip to it. */
  domain: [number, number];
  /** Formats times on the axis and in tooltips. */
  formatTime?: (time: number) => string;
  /** `TimelineChartTrack`s, a `TimelineChartAxis`, and any `TimelineChartRow` of your own. */
  children: ReactNode;
  className?: string;
};

/**
 * Stacked tracks over one shared time range, each with its own label and value scale: a reading
 * as an area, the events on it as dots (or as ticks on a track without readings), and a dashed
 * threshold. For timelines where several quantities move on different scales, e.g. a thread's
 * context tokens, its observations, and when it reflected.
 */
export function TimelineChart({ domain, formatTime = defaultFormatTime, children, className }: TimelineChartProps) {
  return (
    <TimelineChartContext.Provider value={{ domain, formatTime }}>
      <div data-slot="timeline-chart" className={cn('flex flex-col', className)}>
        {children}
      </div>
    </TimelineChartContext.Provider>
  );
}

export type TimelineChartRowProps = {
  label: ReactNode;
  children: ReactNode;
  className?: string;
};

/** A labelled row on the chart's grid, for content of your own (e.g. a zoom or playback control). */
export function TimelineChartRow({ label, children, className }: TimelineChartRowProps) {
  return (
    <div
      data-slot="timeline-chart-row"
      className={cn(
        'grid grid-cols-[--spacing(20)_minmax(0,1fr)] items-center border-b border-border/50 sm:grid-cols-[--spacing(32)_minmax(0,1fr)] md:grid-cols-[--spacing(40)_minmax(0,1fr)]',
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-1 self-stretch border-r border-border/50 pl-3">
        {typeof label === 'string' ? (
          <Txt as="span" variant="meta" tone="muted" className="truncate">
            {label}
          </Txt>
        ) : (
          label
        )}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

export type TimelineChartTrackProps = {
  label: string;
  color: string;
  /** Readings drawn as an area. Without them, `events` draw as ticks across the track. */
  points?: Array<TimelineChartPoint>;
  /** Name of the reading in the tooltip; defaults to the track's label. */
  valueLabel?: string;
  events?: Array<TimelineChartEvent>;
  /** A limit drawn as a dashed line; the scale stretches to keep it in view. */
  threshold?: number;
  /** Pixels; defaults to 44 with readings, 32 without. */
  height?: number;
  formatValue?: (value: number) => string;
  /** Makes events clickable (and focusable): open the message or run behind it. */
  onEventClick?: (event: TimelineChartEvent) => void;
};

const defaultFormatValue = (value: number) => Math.round(value).toLocaleString();

/** One track of a `TimelineChart`. */
export function TimelineChartTrack({
  label,
  color,
  points,
  valueLabel = label,
  events = [],
  threshold,
  height = points ? 44 : 32,
  formatValue = defaultFormatValue,
  onEventClick,
}: TimelineChartTrackProps) {
  const { domain, formatTime } = useTimelineChart();
  const id = useChartDefsId();
  const eventRows = points ? placeTimelineEvents(points, events) : events.map(event => ({ x: event.x, y: 1, event }));
  const yDomain = points ? getTimelineTrackDomain(points, threshold) : TICK_DOMAIN;
  const eventLabel = (event: TimelineChartEvent) => event.label ?? `${label} at ${formatTime(event.x)}`;

  return (
    <TimelineChartRow label={label}>
      <ChartPlot height={height} plotRef={null} onResize={ignoreResize}>
        <ComposedChart margin={points ? TRACK_MARGIN : NO_MARGIN}>
          <defs>
            <linearGradient id={`${id}-area`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={AREA_OPACITY} />
              <stop offset="100%" stopColor={color} stopOpacity={0.04} />
            </linearGradient>
          </defs>
          <XAxis dataKey="x" type="number" domain={domain} allowDataOverflow hide />
          <YAxis type="number" domain={yDomain} allowDataOverflow hide />
          <Tooltip
            {...CHART_TOOLTIP_PROPS}
            cursor={points ? CHART_CURSOR_PROPS : false}
            content={
              <ChartTooltipPosition>
                <TimelineTrackTooltip
                  formatTime={formatTime}
                  formatValue={formatValue}
                  valueLabel={points ? valueLabel : undefined}
                />
              </ChartTooltipPosition>
            }
          />
          {threshold !== undefined && points ? (
            <ReferenceLine y={threshold} stroke={color} strokeDasharray="3 3" strokeOpacity={0.5} />
          ) : null}
          {points ? (
            <Area
              data={points}
              type="linear"
              dataKey="y"
              name={valueLabel}
              stroke={color}
              strokeWidth={LINE_WIDTH}
              fill={`url(#${id}-area)`}
              fillOpacity={1}
              isAnimationActive={false}
              // The hover dot lets clicks through to the event marker under it.
              activeDot={{
                r: EVENT_RADIUS,
                fill: color,
                stroke: 'var(--background)',
                strokeWidth: 2,
                pointerEvents: 'none',
              }}
            />
          ) : null}
          <Scatter
            data={eventRows}
            dataKey="y"
            isAnimationActive={false}
            shape={(props: { cx?: number; cy?: number; payload?: TimelineChartTrackRow }) => {
              const event = props.payload?.event;
              // Events outside a zoomed range aren't drawn, so they aren't in the tab order either.
              if (!event || props.cx === undefined || !isInTimelineDomain(event.x, domain)) return <g />;
              const onClick = onEventClick ? () => onEventClick(event) : undefined;
              if (points && props.cy !== undefined) {
                return (
                  <EventMarker label={eventLabel(event)} onClick={onClick}>
                    <circle cx={props.cx} cy={props.cy} r={EVENT_RADIUS + HIT_SLOP} fill="transparent" />
                    <circle cx={props.cx} cy={props.cy} r={EVENT_RADIUS} fill={color} />
                  </EventMarker>
                );
              }
              return (
                <EventMarker label={eventLabel(event)} onClick={onClick}>
                  <rect
                    x={props.cx - TICK_WIDTH / 2 - HIT_SLOP}
                    y={0}
                    width={TICK_WIDTH + HIT_SLOP * 2}
                    height={height}
                    fill="transparent"
                  />
                  <rect x={props.cx - TICK_WIDTH / 2} y={0} width={TICK_WIDTH} height={height} rx={1} fill={color} />
                </EventMarker>
              );
            }}
          />
        </ComposedChart>
      </ChartPlot>
    </TimelineChartRow>
  );
}

const NO_MARGIN = { top: 0, right: 0, bottom: 0, left: 0 };
/** Ticks sit at 1 on a 0 to 2 scale: the full track height. */
const TICK_DOMAIN: [number, number] = [0, 2];

function ignoreResize() {}

/** An event's marks; a button when the event is clickable. */
function EventMarker({ label, onClick, children }: { label: string; onClick?: () => void; children: ReactNode }) {
  if (!onClick) return <g>{children}</g>;
  const handleKeyDown = (event: KeyboardEvent<SVGGElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    onClick();
  };
  return (
    <g
      role="button"
      tabIndex={0}
      aria-label={label}
      onClick={onClick}
      onKeyDown={handleKeyDown}
      className="cursor-pointer outline-hidden focus-visible:[&>*:last-child]:stroke-foreground focus-visible:[&>*:last-child]:stroke-2"
    >
      {children}
    </g>
  );
}

function TimelineTrackTooltip({
  active,
  payload,
  formatTime,
  formatValue,
  valueLabel,
}: {
  active?: boolean;
  payload?: Array<{ payload?: TimelineChartTrackRow }>;
  formatTime: (time: number) => string;
  formatValue: (value: number) => string;
  valueLabel?: string;
}) {
  // The curve's reading and the event at that time, when the pointer is on one.
  const rows = payload?.flatMap(item => (item.payload ? [item.payload] : [])) ?? [];
  const row = rows[0];
  const event = rows.find(candidate => candidate.event)?.event;
  if (!active || !row) return null;

  return (
    <ChartTooltip className="grid gap-1">
      <span className="text-muted-foreground tabular-nums">{formatTime(row.x)}</span>
      {valueLabel ? (
        <span className="flex items-center justify-between gap-4">
          <span className="text-muted-foreground">{valueLabel}</span>
          <span className="tabular-nums">{formatValue(row.y)}</span>
        </span>
      ) : null}
      {event?.label ? <span>{event.label}</span> : null}
    </ChartTooltip>
  );
}

export type TimelineChartAxisProps = {
  /** How many times to print, spread evenly from start to end. */
  tickCount?: number;
  label?: string;
};

/** The time axis under the tracks. */
export function TimelineChartAxis({ tickCount = 7, label = 'Time' }: TimelineChartAxisProps) {
  const { domain, formatTime } = useTimelineChart();
  return (
    <TimelineChartRow label={label} className="border-b-0">
      <div className="flex justify-between py-1.5">
        {getTimelineTicks(domain, tickCount).map(time => (
          <Txt key={time} as="span" variant="meta" tone="muted" className="tabular-nums">
            {formatTime(time)}
          </Txt>
        ))}
      </div>
    </TimelineChartRow>
  );
}
