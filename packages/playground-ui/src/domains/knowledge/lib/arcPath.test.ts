import { describe, expect, it } from 'vitest';
import { arcPoints } from './arcPath';

describe('arcPoints', () => {
  it('starts and ends where the circle does', () => {
    const points = arcPoints({ x: 0, y: 0 }, { x: 0, y: 200 });
    expect(points[0]).toEqual({ x: 0, y: 0 });
    expect(points.at(-1)).toEqual({ x: 0, y: 200 });
  });

  it('keeps two circles that swap places apart halfway, where a straight move would put them on top of each other', () => {
    const down = arcPoints({ x: 0, y: 0 }, { x: 0, y: 200 });
    const up = arcPoints({ x: 0, y: 200 }, { x: 0, y: 0 });
    const half = Math.floor(down.length / 2);
    const gap = Math.hypot(down[half].x - up[half].x, down[half].y - up[half].y);
    expect(gap).toBeGreaterThan(70);
  });
});
