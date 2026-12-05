export type MarkerDirection = 'previous' | 'next';

// Seeking lands on a marker's time, so only a frame's worth of slack counts as the same spot.
const SAME_SPOT_SECONDS = 0.01;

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
