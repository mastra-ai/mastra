import { describe, expect, it } from 'vitest';
import { findAdjacentMarkerTime } from './video-markers';

describe('findAdjacentMarkerTime', () => {
  const times = [12.01, 12, 12.005, 12.005, 12.006];

  it('steps to each distinct time in order, treating duplicates as one', () => {
    expect(findAdjacentMarkerTime(times, 0, 'next')).toBe(12);
    expect(findAdjacentMarkerTime(times, 12, 'next')).toBe(12.005);
    expect(findAdjacentMarkerTime(times, 12.005, 'next')).toBe(12.006);
    expect(findAdjacentMarkerTime(times, 12.006, 'next')).toBe(12.01);
    expect(findAdjacentMarkerTime(times, 12.01, 'next')).toBeUndefined();
  });

  it('steps back to each distinct time in order', () => {
    expect(findAdjacentMarkerTime(times, 12.01, 'previous')).toBe(12.006);
    expect(findAdjacentMarkerTime(times, 12.006, 'previous')).toBe(12.005);
    expect(findAdjacentMarkerTime(times, 12.005, 'previous')).toBe(12);
    expect(findAdjacentMarkerTime(times, 12, 'previous')).toBeUndefined();
  });

  it('moves on when the reported position is a rounding error away from the marker', () => {
    expect(findAdjacentMarkerTime(times, 12.005 + 1e-6, 'next')).toBe(12.006);
    expect(findAdjacentMarkerTime(times, 12.005 - 1e-6, 'next')).toBe(12.006);
    expect(findAdjacentMarkerTime(times, 12.005 + 1e-6, 'previous')).toBe(12);
    expect(findAdjacentMarkerTime(times, 12.005 - 1e-6, 'previous')).toBe(12);
  });
});
