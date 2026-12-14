import { createContext, use, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentPropsWithoutRef, CSSProperties, ReactNode } from 'react';

import {
  HYPNOGRAM_LANE_HEIGHT,
  hypnogramFraction,
  hypnogramGeometry,
  hypnogramScale,
  hypnogramSegmentAt,
  hypnogramX,
} from './hypnogram-geometry';
import type { HypnogramBox, HypnogramGeometry, HypnogramRect } from './hypnogram-geometry';
import type { HypnogramLane, HypnogramSegment, HypnogramTick } from './hypnogram-types';
import { ChartTooltip } from '@/ds/components/ChartTooltip';
import { Txt } from '@/ds/components/Txt';
import { iconTones } from '@/ds/icons/icon-tones';
import type { IconTone } from '@/ds/icons/icon-tones';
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

/** Dims what isn't the active segment. */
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
  const lit = segments.find(segment => segment.id === active);
  const lane = lit ? lanes.findIndex(({ id }) => id === lit.lane) : -1;
  return (
    <HypnogramContext value={{ lanes, segments, active }}>
      <div className={cn('grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1', className)}>
        {/* The active segment's whole lane lights up, behind its label and the plot. */}
        <div aria-hidden className="pointer-events-none relative col-span-2 col-start-1 row-start-1 -mx-1.5">
          {lit && lane !== -1 ? (
            <div
              data-hypnogram-lane-highlight
              className={cn('absolute inset-x-0 h-7 rounded-md bg-current/10', lit.className)}
              style={{ ...colorStyle(lit), top: lane * HYPNOGRAM_LANE_HEIGHT }}
            />
          ) : null}
        </div>
        {children}
      </div>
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

function useWidth() {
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

function colorStyle({ style, color }: HypnogramSegment): CSSProperties | undefined {
  return color ? { ...style, color } : style;
}

export type HypnogramPlotProps = Omit<
  ComponentPropsWithoutRef<'div'>,
  'children' | 'onPointerMove' | 'onPointerLeave'
> & {
  /** The segment under the pointer as it moves across the plot, `undefined` once it leaves. */
  onScrub?: (segment: string | undefined) => void;
  /**
   * What to show in a tooltip that follows the pointer, given the time under it (0 to 1, the scale
   * segments use) and the segment under it, e.g. the exact time there. While the plot has keyboard
   * focus and the pointer is off it, it sits at the active segment's start, beside the line marking it.
   */
  tooltip?: (at: number, segment: HypnogramSegment | undefined) => ReactNode;
};

/**
 * Whether the browser shows keyboard focus on the element: after a click into the plot it doesn't, so no
 * tooltip lingers once the pointer goes; after a click on a plot that already had it, it still does.
 */
function focusVisible(element: Element) {
  try {
    return element.matches(':focus-visible');
  } catch {
    return false;
  }
}

type TooltipAnchor = { x: number; y: number; at: number; segment: HypnogramSegment | undefined };

function boxOf(geometry: HypnogramGeometry, id: string | undefined) {
  return id === undefined ? undefined : geometry.boxes.find(({ segment }) => segment.id === id);
}

/**
 * Where the tooltip sits: at the pointer while there is one, else, while the plot has keyboard
 * focus, at the active segment's start, reading it.
 */
function tooltipAnchor(
  geometry: HypnogramGeometry,
  pointer: { x: number; y: number } | undefined,
  keyed: HypnogramBox | undefined,
): TooltipAnchor | undefined {
  if (pointer) {
    const segment = hypnogramSegmentAt(geometry.boxes, pointer.x);
    return { ...pointer, at: hypnogramFraction(geometry.scale, pointer.x), segment };
  }
  if (!keyed) return undefined;
  return { x: keyed.x0, y: keyed.cy, at: keyed.segment.start, segment: keyed.segment };
}

/**
 * The lanes and segments. Other props land on the element around the SVG, e.g. a `role="slider"` with its keys.
 * A focusable plot draws no outline. For as long as it has keyboard focus, wherever the pointer is, a solid
 * line in the focus color marks the active segment's start, or the plot's start while none is active. The
 * pointer's line is dashed, so the two never read alike.
 */
export function HypnogramPlot({
  onScrub,
  tooltip,
  className,
  onFocus,
  onBlur,
  onKeyDown,
  onPointerDown,
  ...props
}: HypnogramPlotProps) {
  const { lanes, segments, active } = useHypnogram();
  const { ref, width } = useWidth();
  const [pointer, setPointer] = useState<number>();
  const [pointerY, setPointerY] = useState(0);
  const [keyboard, setKeyboard] = useState(false);
  const geometry = width > 0 ? hypnogramGeometry(lanes, segments, width) : undefined;
  const hovered = pointer === undefined ? undefined : { x: pointer, y: pointerY };
  const keyed = geometry && keyboard ? boxOf(geometry, active) : undefined;
  const anchor = geometry && tooltipAnchor(geometry, hovered, keyed);
  const caret = geometry && keyboard ? (keyed?.x0 ?? hypnogramX(geometry.scale, 0)) : undefined;
  return (
    <div
      ref={ref}
      {...props}
      className={cn('relative col-start-2 row-start-1 rounded-sm outline-hidden', className)}
      style={{ height: lanes.length * HYPNOGRAM_LANE_HEIGHT }}
      onFocus={event => {
        const keyed = focusVisible(event.currentTarget);
        setKeyboard(keyed);
        // Tabbing in takes over from a pointer resting on the plot, as a key does.
        if (keyed) setPointer(undefined);
        onFocus?.(event);
      }}
      onBlur={event => {
        setKeyboard(false);
        onBlur?.(event);
      }}
      onKeyDown={event => {
        // Keys take over from a pointer resting on the plot: the tooltip follows the selection until it moves again.
        setKeyboard(true);
        setPointer(undefined);
        onKeyDown?.(event);
      }}
      onPointerDown={event => {
        setKeyboard(focusVisible(event.currentTarget));
        onPointerDown?.(event);
      }}
      onPointerMove={event => {
        if (!geometry) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        const x = event.clientX - bounds.left;
        setPointer(x);
        setPointerY(event.clientY - bounds.top);
        onScrub?.(hypnogramSegmentAt(geometry.boxes, x)?.id);
      }}
      onPointerLeave={() => {
        setPointer(undefined);
        onScrub?.(undefined);
      }}
    >
      {geometry ? (
        <HypnogramSvg geometry={geometry} width={width} active={active} pointer={pointer} caret={caret} />
      ) : null}
      {anchor && tooltip ? (
        <ChartTooltip
          aria-hidden
          className={cn(
            // Beside the cursor line, on whichever side has room, so it never covers what the line points at.
            'pointer-events-none absolute z-10 -translate-y-1/2 whitespace-nowrap',
            anchor.x > width / 2 ? '-translate-x-[calc(100%+0.5rem)]' : 'translate-x-2',
          )}
          style={{ left: anchor.x, top: anchor.y }}
        >
          {tooltip(anchor.at, anchor.segment)}
        </ChartTooltip>
      ) : null}
    </div>
  );
}

const BREAK_GAP = 7;
const BREAK_MIN = 16;

/** A broken bar draws as two pieces with a gap in the middle. */
function splitBlock(block: HypnogramRect, broken?: boolean): HypnogramRect[] {
  if (!broken || block.width < BREAK_MIN) return [block];
  const half = (block.width - BREAK_GAP) / 2;
  return [
    { ...block, width: half },
    { ...block, x: block.x + half + BREAK_GAP, width: half },
  ];
}

/** Two slanted strokes in a broken bar's gap, like an axis break. */
/** Where a live marker sits: inside the end of its bar, so it never pokes past the container. */
function markerX(block: HypnogramRect) {
  return block.x + block.width - Math.min(block.height / 2, block.width / 2);
}

function breakMark(block: HypnogramRect) {
  const mid = block.x + block.width / 2;
  const [top, bottom] = [block.y + 1, block.y + block.height - 1];
  return [-1.5, 1.5].map(dx => `M${mid + dx - 1.5} ${bottom}L${mid + dx + 1.5} ${top}`).join('');
}

function HypnogramSvg({
  geometry,
  width,
  active,
  pointer,
  caret,
}: {
  geometry: HypnogramGeometry;
  width: number;
  active?: string;
  /** Where the pointer is, marked with a dashed line. */
  pointer?: number;
  /** Where keyboard focus is, marked with a solid line. */
  caret?: number;
}) {
  // useId has colons, which a url(#…) reference can trip on.
  const id = `hypnogram${useId().replace(/[^\w-]/g, '')}`;
  const { boxes, shells, joins, height } = geometry;
  const hatchOf = (index: number) => `url(#${id}-hatch-${index})`;
  // While a segment is active every band fades too: a band reaches into both containers it joins.
  const faded = (ids: string[]) => (active === undefined ? false : ids.length === 0 || dimmed(active, ...ids));
  return (
    <svg
      aria-hidden
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="absolute inset-0 overflow-visible [--hypnogram-tint:0.32] dark:[--hypnogram-tint:0.45]"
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
      {/* Bands and containers sit in one layer per strength, drawn opaque and faded as a whole, so where they overlap the tint doesn't double up. */}
      {[false, true].map(dim => (
        <g
          key={String(dim)}
          aria-hidden
          data-dimmed={dim || undefined}
          className={fade}
          style={{ opacity: dim ? 'calc(var(--hypnogram-tint) * 0.3)' : 'var(--hypnogram-tint)' }}
        >
          {joins.map((join, index) =>
            faded([]) === dim ? (
              <path key={`${join.from.id}>${join.to.id}`} d={join.path} fill={`url(#${id}-join-${index})`} />
            ) : null,
          )}
          {shells.map(({ segment, ids, path }) =>
            faded(ids) === dim ? (
              <path
                key={segment.id}
                d={path}
                fill="currentColor"
                className={segment.className}
                style={colorStyle(segment)}
              />
            ) : null,
          )}
        </g>
      ))}
      <g aria-hidden>
        {boxes.map(({ segment, block, cy }, index) => (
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
              <>
                {splitBlock(block, segment.broken).map(piece => (
                  <rect
                    key={piece.x}
                    x={piece.x}
                    y={piece.y}
                    width={piece.width}
                    height={piece.height}
                    rx={piece.radius}
                    fill={segment.fill === 'hatched' ? hatchOf(index) : 'currentColor'}
                    stroke={segment.fill === 'hatched' ? 'currentColor' : undefined}
                    strokeOpacity={0.45}
                  />
                ))}
                {segment.broken && block.width >= BREAK_MIN ? (
                  <path
                    d={breakMark(block)}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.25}
                    strokeLinecap="round"
                  />
                ) : null}
              </>
            )}
            {segment.marker === 'pulse' ? (
              <>
                <circle
                  cx={markerX(block)}
                  cy={cy}
                  r={4}
                  fill="currentColor"
                  className="origin-center opacity-40 [transform-box:fill-box] motion-safe:animate-ping"
                />
                <circle cx={markerX(block)} cy={cy} r={2} fill="var(--background)" />
              </>
            ) : segment.marker === 'open' ? (
              <circle cx={markerX(block)} cy={cy} r={2.5} fill="none" stroke="var(--background)" strokeWidth={1.5} />
            ) : null}
          </g>
        ))}
        {pointer === undefined ? null : (
          <line x1={pointer} x2={pointer} y1={0} y2={height} stroke="var(--border-strong)" strokeDasharray="2 2" />
        )}
        {caret === undefined ? null : (
          <line
            data-hypnogram-caret
            x1={caret}
            x2={caret}
            y1={0}
            y2={height}
            stroke="var(--border-focus)"
            strokeWidth={2}
          />
        )}
      </g>
    </svg>
  );
}

/**
 * Labels under the plot, on the scale the plot lays its segments out on. A label near an edge lines
 * up with it instead of hanging past it.
 */
export function HypnogramAxis({ ticks, className }: { ticks: readonly HypnogramTick[]; className?: string }) {
  const { lanes, segments } = useHypnogram();
  const { ref, width } = useWidth();
  const scale = width > 0 ? hypnogramScale(lanes, segments, width) : undefined;
  return (
    <div ref={ref} aria-hidden className={cn('relative col-start-2 h-4', className)}>
      {ticks.map(tick => {
        const across = scale ? hypnogramX(scale, tick.at) / width : tick.at;
        return (
          <Txt
            key={`${tick.at}:${tick.label}`}
            as="span"
            variant="caption"
            tone="faint"
            className={cn(
              'absolute top-0 whitespace-nowrap',
              across < 0.12 ? 'translate-x-0' : across > 0.88 ? '-translate-x-full' : '-translate-x-1/2',
            )}
            style={{ left: `${across * 100}%` }}
          >
            {tick.label}
          </Txt>
        );
      })}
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
  tone,
  className,
  style,
  children,
}: {
  fill?: HypnogramSegment['fill'];
  /** Ink of the swatch, for segments drawn in a text tone (e.g. `muted`). Omitted, it takes the text's color. */
  tone?: IconTone;
  /** Sets the swatch color, like a segment's `className`, for a hue the tones don't have. */
  className?: string;
  /** Custom properties the swatch's classes read, like a segment's `style`. */
  style?: CSSProperties;
  children: ReactNode;
}) {
  const id = `hypnogram-key${useId().replace(/[^\w-]/g, '')}`;
  return (
    <span className="flex items-center gap-1.5">
      <svg
        aria-hidden
        width={12}
        height={8}
        viewBox="0 0 12 8"
        className={cn('shrink-0', tone && iconTones[tone], className)}
        style={style}
      >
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
