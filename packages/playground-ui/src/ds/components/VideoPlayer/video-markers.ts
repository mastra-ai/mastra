export type MarkerDirection = 'previous' | 'next';

const SAME_SPOT_SECONDS = 0.5;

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
