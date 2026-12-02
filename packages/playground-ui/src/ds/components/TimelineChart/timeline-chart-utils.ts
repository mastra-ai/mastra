/** A reading of a track's value at a time (ms). */
export type TimelineChartPoint = { x: number; y: number };

/** Something that happened at a time (ms): a message, a run, a reflection. */
export type TimelineChartEvent = { x: number; id?: string; label?: string };

/**
 * One row a track draws, readings and events together so hovering either shows its tooltip. `y` is
 * the value at `x`; `areaY` is the same value where the curve runs and absent outside the readings,
 * so an event there doesn't stretch the curve.
 */
export type TimelineChartTrackRow = { x: number; y: number; areaY?: number; event?: TimelineChartEvent };

/**
 * A track's rows: each reading, and each event on the line between the readings around it (level
 * with the nearest reading outside them). A point on a straight segment leaves the curve's shape as
 * it was, so events only add dots.
 */
export function buildTimelineTrackRows(
  points: Array<TimelineChartPoint>,
  events: Array<TimelineChartEvent>,
): Array<TimelineChartTrackRow> {
  const readings = points.toSorted((left, right) => left.x - right.x);
  const first = readings[0]?.x;
  const last = readings.at(-1)?.x;
  const readingRows: Array<TimelineChartTrackRow> = readings.map(reading => ({
    x: reading.x,
    y: reading.y,
    areaY: reading.y,
  }));
  const readingRowAt = new Map(readingRows.map(row => [row.x, row]));
  const eventRows = events.flatMap(event => {
    // An event at a reading's time shares its row, so hovering there shows both.
    const readingRow = readingRowAt.get(event.x);
    if (readingRow && !readingRow.event) {
      readingRow.event = event;
      return [];
    }
    // Further events at that time take the same value, so they can't add a step to the curve.
    const y = readingRow?.y ?? valueAt(readings, event.x);
    const onCurve = first !== undefined && last !== undefined && event.x >= first && event.x <= last;
    return [onCurve ? { x: event.x, y, areaY: y, event } : { x: event.x, y, event }];
  });
  return [...readingRows, ...eventRows].toSorted((left, right) => left.x - right.x);
}

function valueAt(readings: Array<TimelineChartPoint>, x: number) {
  const nextIndex = readings.findIndex(reading => reading.x >= x);
  const next = readings[nextIndex];
  const previous = nextIndex === -1 ? readings.at(-1) : readings[nextIndex - 1];
  if (!next) return previous?.y ?? 0;
  if (!previous || next.x === x) return next.y;
  return previous.y + ((next.y - previous.y) * (x - previous.x)) / (next.x - previous.x);
}

/** A track's value scale: from 0 (or below, for negative values) to its highest reading or threshold. */
export function getTimelineTrackDomain(points: Array<TimelineChartPoint>, threshold?: number): [number, number] {
  // A loop, not Math.min(...values): a long thread can have more readings than a call takes arguments.
  let min = Math.min(0, threshold ?? 0);
  let max = Math.max(0, threshold ?? 0);
  for (const point of points) {
    min = Math.min(min, point.y);
    max = Math.max(max, point.y);
  }
  return [min, max > min ? max : min + 1];
}

/** Whether a time is inside the visible range. */
export function isInTimelineDomain(x: number, [start, end]: [number, number]) {
  return x >= start && x <= end;
}

/** `count` times spread evenly across the range, first and last on its ends. */
export function getTimelineTicks([start, end]: [number, number], count: number) {
  if (count < 2) return [start];
  return Array.from({ length: count }, (_, index) => start + ((end - start) * index) / (count - 1));
}
