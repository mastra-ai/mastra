import type { CSSProperties, ReactNode } from 'react';

/** A row of the chart, top to bottom in the order given: a sleep stage, a workflow phase. */
export type HypnogramLane = {
  id: string;
  /** What `HypnogramLaneLabels` hands its render function; the chart itself doesn't read it. */
  label?: ReactNode;
};

/**
 * A stretch of time spent in one lane. Segments are drawn in time order, and each change of
 * lane between one segment and the next is joined by a band.
 */
export type HypnogramSegment = {
  id: string;
  /** The `id` of the lane it sits in. Segments in a lane the chart doesn't have are left out. */
  lane: string;
  /** Where it starts and ends across the plot, from 0 to 1. The host picks the scale. */
  start: number;
  end: number;
  /** Sets its color through `color`, e.g. a `text-*` tone class. The chart draws in `currentColor`. */
  className?: string;
  /** A CSS color, when there's no class for it. */
  color?: string;
  /** Custom properties its `className` reads, e.g. the `--icon-hue` of a `hue` tone. */
  style?: CSSProperties;
  /** `hatched` for time that counts less, e.g. waiting. Default `solid`. */
  fill?: 'solid' | 'hatched';
  /** `point` draws a moment (an end state) as a ringed dot at `start`. Default `bar`. */
  shape?: 'bar' | 'point';
  /** A mark at its end: `pulse` for something running now, `open` for something resting now. */
  marker?: 'pulse' | 'open';
  /** Marks a bar the host drew shorter than its real length with a break in the middle. */
  broken?: boolean;
};

/** A label under the plot at a point across it, from 0 to 1. */
export type HypnogramTick = { at: number; label: string };
