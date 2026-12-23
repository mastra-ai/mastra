export type MarkerDirection = 'previous' | 'next';

// Distinct event timestamps are at least a millisecond apart, and exact duplicates collapse on their
// own as one seek destination. A 0.1 ms slack absorbs float rounding in the position without
// merging two distinct events. Coarser position clocks are handled by the caller, which starts
// from the exact time it last sought to.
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
