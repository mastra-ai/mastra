export type MarkerDirection = 'previous' | 'next';

// After a seek to a marker, the reported position can differ from the marker's time by float or
// microsecond rounding (well under 1 µs). Distinct event timestamps are at least a millisecond apart.
// A 0.1 ms slack absorbs the rounding, so the next jump leaves the current marker, without merging
// any two distinct events. Exact duplicates collapse on their own, as they are one seek destination.
const SAME_SPOT_SECONDS = 0.0001;

export function findAdjacentMarkerTime(times: number[], current: number, direction: MarkerDirection) {
  if (direction === 'next') {
    return times.filter(time => time > current + SAME_SPOT_SECONDS).toSorted((a, b) => a - b)[0];
  }
  return times.filter(time => time < current - SAME_SPOT_SECONDS).toSorted((a, b) => b - a)[0];
}

export function readMarkerTimes(container: HTMLElement) {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-slot="video-player-marker"]'), marker =>
    Number(marker.dataset.time),
  );
}
