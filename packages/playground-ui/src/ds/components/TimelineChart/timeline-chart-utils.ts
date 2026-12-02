/** A reading of a track's value at a time (ms). */
export type TimelineChartPoint = { x: number; y: number };

/** Something that happened at a time (ms): a message, a run, a reflection. */
export type TimelineChartEvent = { x: number; id?: string; label?: string };

/** One row a track draws: the value at `x`, and the event there, if any. */
export type TimelineChartTrackRow = { x: number; y: number; event?: TimelineChartEvent };

/**
 * The rows of a track with a value and events. Each event sits on the value at its time: the last
 * reading at or before it (0 before the first), so an event dot lands on the area under it. A
 * reading and events at the same time give one row per event, all at the new reading.
 */
export function buildTimelineTrackRows(
  points: Array<TimelineChartPoint>,
  events: Array<TimelineChartEvent> = [],
): Array<TimelineChartTrackRow> {
  const valueAt = new Map(points.map(point => [point.x, point.y]));
  const eventsAt = new Map<number, Array<TimelineChartEvent>>();
  for (const event of events) eventsAt.set(event.x, [...(eventsAt.get(event.x) ?? []), event]);
  const times = [...new Set([...valueAt.keys(), ...eventsAt.keys()])].toSorted((left, right) => left - right);

  let value = 0;
  return times.flatMap(x => {
    value = valueAt.get(x) ?? value;
    const atTime = eventsAt.get(x);
    if (!atTime) return [{ x, y: value }];
    return atTime.map(event => ({ x, y: value, event }));
  });
}

/** The top of a track's value scale: its highest reading, or the threshold when that is higher. */
export function getTimelineTrackMax(points: Array<TimelineChartPoint>, threshold?: number) {
  const max = Math.max(0, threshold ?? 0, ...points.map(point => point.y));
  return max > 0 ? max : 1;
}

/** `count` times spread evenly across the range, first and last on its ends. */
export function getTimelineTicks([start, end]: [number, number], count: number) {
  if (count < 2) return [start];
  return Array.from({ length: count }, (_, index) => start + ((end - start) * index) / (count - 1));
}
