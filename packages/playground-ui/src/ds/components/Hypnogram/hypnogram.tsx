import { createContext, use, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentPropsWithoutRef, CSSProperties, ReactNode } from 'react';

import { HYPNOGRAM_LANE_HEIGHT, hypnogramGeometry, hypnogramSegmentAt } from './hypnogram-geometry';
import type { HypnogramGeometry } from './hypnogram-geometry';
import type { HypnogramLane, HypnogramSegment, HypnogramTick } from './hypnogram-types';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

type HypnogramContextValue = {
  lanes: readonly HypnogramLane[];
  segments: readonly HypnogramSegment[];
  active?: string;
};

const HypnogramContext = createContext<HypnogramContextValue | null>(null);

function useHypnogram() {
  const context = use(HypnogramContext);
  if (!context) throw new Error('Hypnogram parts must be rendered inside <Hypnogram>');
  return context;
}

/** Dims what isn't the active segment or joined to it. */
const dimmed = (active: string | undefined, ...ids: string[]) => active !== undefined && !ids.includes(active);
const fade = 'motion-safe:transition-opacity';

export type HypnogramProps = {
  lanes: readonly HypnogramLane[];
  segments: readonly HypnogramSegment[];
  /** The segment to bring forward; the rest dim. */
  active?: string;
  className?: string;
  /** `HypnogramLaneLabels`, `HypnogramPlot`, `HypnogramAxis`, in any order. */
  children: ReactNode;
};

/**
 * A chart of stretches of time spent in one of a few states, one lane per state, like a sleep
 * hypnogram: each stretch sits in a tinted container, and a band joins it to the next one.
 * Compose it from `HypnogramLaneLabels`, `HypnogramPlot` and `HypnogramAxis`.
 */
export function Hypnogram({ lanes, segments, active, className, children }: HypnogramProps) {
  return (
    <HypnogramContext value={{ lanes, segments, active }}>
      <div className={cn('grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1', className)}>{children}</div>
    </HypnogramContext>
  );
}

/** The lane names, left of the plot, one row per lane. */
export function HypnogramLaneLabels({
  children,
  className,
}: {
  children: (lane: HypnogramLane, index: number) => ReactNode;
  className?: string;
}) {
  const { lanes } = useHypnogram();
  return (
    <ul aria-hidden className={cn('col-start-1 row-start-1 m-0 flex list-none flex-col p-0', className)}>
      {lanes.map((lane, index) => (
        <li key={lane.id} className="flex h-7 min-w-0 items-center">
          {children(lane, index)}
        </li>
      ))}
    </ul>
  );
}

function usePlotWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    setWidth(element.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => entry && setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

function colorStyle(segment: HypnogramSegment): CSSProperties | undefined {
  return segment.color ? { color: segment.color } : undefined;
}

export type HypnogramPlotProps = Omit<
  ComponentPropsWithoutRef<'div'>,
  'children' | 'onPointerMove' | 'onPointerLeave'
> & {
  /** The segment under the pointer as it moves across the plot, `undefined` once it leaves. */
  onScrub?: (segment: string | undefined) => void;
};

/** The lanes and segments. Other props land on the element around the SVG, e.g. a `role="slider"` with its keys. */
export function HypnogramPlot({ onScrub, className, ...props }: HypnogramPlotProps) {
  const { lanes, segments, active } = useHypnogram();
  const { ref, width } = usePlotWidth();
  const [pointer, setPointer] = useState<number>();
  const geometry = width > 0 ? hypnogramGeometry(lanes, segments, width) : undefined;
  return (
    <div
      ref={ref}
      {...props}
      className={cn('relative col-start-2 row-start-1 rounded-sm', className)}
      style={{ height: lanes.length * HYPNOGRAM_LANE_HEIGHT }}
      onPointerMove={event => {
        if (!geometry) return;
        const x = event.clientX - event.currentTarget.getBoundingClientRect().left;
        setPointer(x);
        onScrub?.(hypnogramSegmentAt(geometry.boxes, x)?.id);
      }}
      onPointerLeave={() => {
        setPointer(undefined);
        onScrub?.(undefined);
      }}
    >
      {geometry ? <HypnogramSvg geometry={geometry} width={width} active={active} pointer={pointer} /> : null}
      {geometry?.boxes.map(({ segment, x0, x1, cy }) =>
        segment.caption ? (
          <Txt
            key={segment.id}
            as="span"
            variant="caption"
            tone="muted"
            aria-hidden
            className={cn(
              'pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-sm bg-background/85 px-1 leading-none whitespace-nowrap',
              fade,
              dimmed(active, segment.id) && 'opacity-30',
            )}
            style={{ left: (x0 + x1) / 2, top: cy }}
          >
            {segment.caption}
          </Txt>
        ) : null,
      )}
    </div>
  );
}

function HypnogramSvg({
  geometry,
  width,
  active,
  pointer,
}: {
  geometry: HypnogramGeometry;
  width: number;
  active?: string;
  pointer?: number;
}) {
  // useId has colons, which a url(#…) reference can trip on.
  const id = `hypnogram${useId().replace(/[^\w-]/g, '')}`;
  const { boxes, shells, joins, height } = geometry;
  const hatchOf = (index: number) => `url(#${id}-hatch-${index})`;
  return (
    <svg
      aria-hidden
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="absolute inset-0 overflow-visible [--hypnogram-tint:0.24] dark:[--hypnogram-tint:0.34]"
    >
      <defs>
        {joins.map((join, index) => (
          <linearGradient
            key={`${join.from.id}>${join.to.id}`}
            id={`${id}-join-${index}`}
            gradientUnits="userSpaceOnUse"
            x1={join.x}
            x2={join.x}
            y1={join.y0}
            y2={join.y1}
          >
            <stop offset="0" stopColor="currentColor" className={join.from.className} style={colorStyle(join.from)} />
            <stop offset="1" stopColor="currentColor" className={join.to.className} style={colorStyle(join.to)} />
          </linearGradient>
        ))}
        {boxes.map(({ segment }, index) =>
          segment.fill === 'hatched' ? (
            <pattern
              key={segment.id}
              id={`${id}-hatch-${index}`}
              width={4}
              height={4}
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
              className={segment.className}
              style={colorStyle(segment)}
            >
              <rect width={4} height={4} fill="currentColor" fillOpacity={0.18} />
              <line x1={0} y1={0} x2={0} y2={4} stroke="currentColor" strokeWidth={1.5} strokeOpacity={0.7} />
            </pattern>
          ) : null,
        )}
      </defs>
      <g aria-hidden>
        {shells.map(({ segment, ids, rect }) => (
          <rect
            key={segment.id}
            x={rect.x}
            y={rect.y}
            width={rect.width}
            height={rect.height}
            rx={rect.radius}
            fill="currentColor"
            className={cn(segment.className, fade, dimmed(active, ...ids) && 'opacity-30')}
            style={{ ...colorStyle(segment), fillOpacity: 'var(--hypnogram-tint)' }}
          />
        ))}
        {joins.map((join, index) => (
          <path
            key={`${join.from.id}>${join.to.id}`}
            d={join.path}
            fill={`url(#${id}-join-${index})`}
            className={cn(fade, dimmed(active, join.from.id, join.to.id) && 'opacity-30')}
            style={{ fillOpacity: 'var(--hypnogram-tint)' }}
          />
        ))}
        {boxes.map(({ segment, block, x1, cy }, index) => (
          <g
            key={segment.id}
            className={cn(segment.className, fade, dimmed(active, segment.id) && 'opacity-30')}
            style={colorStyle(segment)}
          >
            {segment.shape === 'point' ? (
              <>
                <circle cx={block.x} cy={cy} r={4.5} fill="none" stroke="currentColor" strokeWidth={1.5} />
                <circle cx={block.x} cy={cy} r={2} fill="currentColor" />
              </>
            ) : (
              <rect
                x={block.x}
                y={block.y}
                width={block.width}
                height={block.height}
                rx={block.radius}
                fill={segment.fill === 'hatched' ? hatchOf(index) : 'currentColor'}
                stroke={segment.fill === 'hatched' ? 'currentColor' : undefined}
                strokeOpacity={0.45}
              />
            )}
            {segment.marker === 'pulse' ? (
              <>
                <circle
                  cx={x1}
                  cy={cy}
                  r={4}
                  fill="currentColor"
                  className="origin-center opacity-40 [transform-box:fill-box] motion-safe:animate-ping"
                />
                <circle cx={x1} cy={cy} r={2.5} fill="currentColor" />
              </>
            ) : segment.marker === 'open' ? (
              <circle cx={x1} cy={cy} r={3} fill="none" stroke="currentColor" strokeWidth={1.5} />
            ) : null}
          </g>
        ))}
        {pointer === undefined ? null : (
          <line x1={pointer} x2={pointer} y1={0} y2={height} stroke="var(--border-strong)" strokeDasharray="2 2" />
        )}
      </g>
    </svg>
  );
}

/** Labels under the plot. A label near an edge lines up with it instead of hanging past it. */
export function HypnogramAxis({ ticks, className }: { ticks: readonly HypnogramTick[]; className?: string }) {
  return (
    <div aria-hidden className={cn('relative col-start-2 h-4', className)}>
      {ticks.map(tick => (
        <Txt
          key={`${tick.at}:${tick.label}`}
          as="span"
          variant="caption"
          tone="faint"
          className={cn(
            'absolute top-0 whitespace-nowrap',
            tick.at < 0.12 ? 'translate-x-0' : tick.at > 0.88 ? '-translate-x-full' : '-translate-x-1/2',
          )}
          style={{ left: `${tick.at * 100}%` }}
        >
          {tick.label}
        </Txt>
      ))}
    </div>
  );
}

/** A key under the chart. Put `HypnogramLegendItem`s in it. */
export function HypnogramLegend({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('col-start-2 flex flex-wrap items-center gap-x-3 gap-y-1', className)}>{children}</div>;
}

/** One entry of the key: a swatch drawn the way the plot draws that fill, and what it means. */
export function HypnogramLegendItem({
  fill = 'solid',
  className,
  children,
}: {
  fill?: HypnogramSegment['fill'];
  /** Sets the swatch color, like a segment's `className`. */
  className?: string;
  children: ReactNode;
}) {
  const id = `hypnogram-key${useId().replace(/[^\w-]/g, '')}`;
  return (
    <span className="flex items-center gap-1.5">
      <svg aria-hidden width={12} height={8} viewBox="0 0 12 8" className={cn('shrink-0', className)}>
        {fill === 'hatched' ? (
          <>
            <pattern id={id} width={4} height={4} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width={4} height={4} fill="currentColor" fillOpacity={0.18} />
              <line x1={0} y1={0} x2={0} y2={4} stroke="currentColor" strokeWidth={1.5} strokeOpacity={0.7} />
            </pattern>
            <rect
              x={0.5}
              y={0.5}
              width={11}
              height={7}
              rx={2}
              fill={`url(#${id})`}
              stroke="currentColor"
              strokeOpacity={0.45}
            />
          </>
        ) : (
          <rect width={12} height={8} rx={2} fill="currentColor" />
        )}
      </svg>
      <Txt as="span" variant="caption" tone="muted">
        {children}
      </Txt>
    </span>
  );
}
