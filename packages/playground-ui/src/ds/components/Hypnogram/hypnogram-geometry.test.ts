import { describe, expect, it } from 'vitest';

import {
  HYPNOGRAM_LANE_HEIGHT,
  hypnogramFraction,
  hypnogramGeometry,
  hypnogramScale,
  hypnogramSegmentAt,
  hypnogramX,
} from './hypnogram-geometry';
import type { HypnogramSegment } from './hypnogram-types';

const lanes = [{ id: 'awake' }, { id: 'light' }, { id: 'deep' }];
const segment = (id: string, lane: string, start: number, end: number, extra: Partial<HypnogramSegment> = {}) => ({
  id,
  lane,
  start,
  end,
  ...extra,
});

describe('hypnogramGeometry', () => {
  it('places each segment in its lane, sized by its share of the width', () => {
    const { boxes, height } = hypnogramGeometry(
      lanes,
      [segment('a', 'awake', 0, 0.25), segment('b', 'deep', 0.25, 1)],
      204,
    );

    expect(height).toBe(3 * HYPNOGRAM_LANE_HEIGHT);
    expect(boxes.map(({ segment: { id }, lane, x0, x1 }) => [id, lane, x0, x1])).toEqual([
      ['a', 0, 2, 52],
      ['b', 2, 52, 202],
    ]);
  });

  it('keeps a very short segment visible', () => {
    const { boxes } = hypnogramGeometry(lanes, [segment('a', 'awake', 0.5, 0.5001)], 200);

    expect(boxes[0].x1 - boxes[0].x0).toBe(4);
  });

  it('starts the next segment where a very short one ends, so two are never drawn at once', () => {
    const { boxes, joins } = hypnogramGeometry(
      lanes,
      [segment('a', 'awake', 0, 0.001), segment('b', 'deep', 0.001, 1)],
      204,
    );

    expect(boxes.map(({ segment: { id }, x0, x1 }) => [id, x0, x1])).toEqual([
      ['a', 2, 6],
      ['b', 6, 202],
    ]);
    // The band sits where one hands over to the next, not under the short one.
    expect(joins.map(({ x }) => x)).toEqual([6]);
  });

  it('ends the segment before a just-started one where the new bar begins, at the right edge', () => {
    const { boxes, joins } = hypnogramGeometry(
      lanes,
      [segment('a', 'awake', 0, 0.999), segment('b', 'deep', 0.999, 1)],
      204,
    );

    expect(boxes.map(({ segment: { id }, x0, x1 }) => [id, x0, x1])).toEqual([
      ['a', 2, 198],
      ['b', 198, 202],
    ]);
    expect(joins.map(({ x }) => x)).toEqual([198]);
  });

  it('lays a run of very short segments end to end, each still visible', () => {
    const quick = Array.from({ length: 6 }, (_, index) =>
      segment(String(index), index % 2 ? 'deep' : 'awake', index * 0.001, (index + 1) * 0.001),
    );
    const { boxes } = hypnogramGeometry(lanes, [...quick, segment('rest', 'light', 0.006, 1)], 204);

    expect(boxes.map(({ x0, x1 }) => [x0, x1])).toEqual([
      [2, 6],
      [6, 10],
      [10, 14],
      [14, 18],
      [18, 22],
      [22, 26],
      [26, 202],
    ]);
  });

  it('fits a run too crowded for the minimum width inside the plot, each stay still sized by its time', () => {
    const crowded = Array.from({ length: 80 }, (_, index) =>
      segment(String(index), index % 2 ? 'deep' : 'awake', index / 80, (index + 1) / 80),
    );
    const { boxes } = hypnogramGeometry(lanes, crowded, 204);

    expect(boxes.map(({ x0, x1 }) => [x0, x1])).toEqual(
      Array.from({ length: 80 }, (_, index) => [2 + index * 2.5, 4.5 + index * 2.5]),
    );
  });

  it('keeps a long stay among a crowd of short ones on the time scale, with at least half its share', () => {
    // 140 s awake, 160 one-second stays, then 100 s deep: 400 s in a plot 300 px across.
    const quick = Array.from({ length: 160 }, (_, index) =>
      segment(`q${index}`, index % 2 ? 'light' : 'deep', (140 + index) / 400, (141 + index) / 400),
    );
    const stays = [segment('long', 'awake', 0, 140 / 400), ...quick, segment('last', 'deep', 300 / 400, 1)];
    const { boxes, scale } = hypnogramGeometry(lanes, stays, 304);
    const long = boxes[0];
    const last = boxes.at(-1);

    expect(long?.x0).toBe(2);
    expect((long?.x1 ?? 0) - (long?.x0 ?? 0)).toBeGreaterThanOrEqual((140 / 400) * 300 * 0.5);
    expect(last?.x1).toBe(302);
    // The pointer 142.1 s in reads back 142.1 s, over the stay that holds it.
    const x = hypnogramX(scale, 142.1 / 400);
    expect(hypnogramFraction(scale, x) * 400).toBeCloseTo(142.1, 6);
    expect(hypnogramSegmentAt(boxes, x)?.id).toBe('q2');
  });

  it('shares one container between segments that follow each other in a lane', () => {
    const { shells, joins } = hypnogramGeometry(
      lanes,
      [segment('a', 'light', 0, 0.3), segment('b', 'light', 0.3, 0.6), segment('c', 'deep', 0.6, 1)],
      200,
    );

    expect(shells.map(shell => shell.ids)).toEqual([['a', 'b'], ['c']]);
    expect(joins.map(({ from, to }) => [from.id, to.id])).toEqual([['b', 'c']]);
  });

  it('joins two lanes with a band that runs from one container to the other', () => {
    const { shells, joins } = hypnogramGeometry(
      lanes,
      [segment('a', 'deep', 0, 0.5), segment('b', 'awake', 0.5, 1)],
      200,
    );
    const [deep, awake] = shells.map(shell => shell.rect);
    const [band] = joins;

    // Going up: the gradient starts at the lower container and ends at the upper one.
    expect(band.y0).toBe(deep.y);
    expect(band.y1).toBe(awake.y + awake.height);
    // It sits on the move, its sides flush with the edges of the two containers it joins.
    expect(band.path.startsWith(`M${awake.x} `)).toBe(true);
    expect(band.path).toContain(`H${deep.x + deep.width}V`);
    // Rounded joins where a container runs on past the band.
    expect(band.path.match(/A/g)).toHaveLength(2);
  });

  it('keeps a point clear of the plot edge and skips lanes nobody listed', () => {
    const { boxes, shells } = hypnogramGeometry(
      lanes,
      [segment('a', 'awake', 0, 1), segment('b', 'gone', 1, 1), segment('c', 'deep', 1, 1, { shape: 'point' })],
      200,
    );

    expect(boxes.map(box => box.segment.id)).toEqual(['a', 'c']);
    expect(boxes[1].x0).toBe(193);
    expect(shells[1].rect).toMatchObject({ x: 186, width: 14 });
  });
});

describe('joins into a point', () => {
  it('runs the band down the middle of the point, without rounded joins on its round container', () => {
    const { boxes, joins } = hypnogramGeometry(
      lanes,
      [segment('a', 'awake', 0, 1), segment('b', 'deep', 1, 1, { shape: 'point' })],
      200,
    );
    const point = boxes.find(box => box.segment.id === 'b');
    const [band] = joins;

    expect(band.x).toBe(point?.x0);
    // Rounded joins on the bar's two sides, none on the point's round container.
    expect(band.path.match(/A/g)).toHaveLength(2);
  });
});

describe('a point after a gap', () => {
  it('sits over the bar next to it, so the band lands inside both containers', () => {
    for (const width of [120, 240, 400]) {
      const { boxes, shells, joins } = hypnogramGeometry(
        lanes,
        [segment('a', 'deep', 0, 0.8), segment('b', 'awake', 1, 1, { shape: 'point' })],
        width,
      );
      const [bar, point] = boxes;
      const [band] = joins;
      const barShell = shells[0]?.rect;
      expect(point?.x0).toBeLessThanOrEqual(bar?.x1 ?? 0);
      expect(band?.x).toBe(point?.x0);
      expect((band?.x ?? 0) + 2).toBeLessThanOrEqual((barShell?.x ?? 0) + (barShell?.width ?? 0));
    }
  });
});

describe('a band next to a container side', () => {
  it('never leaves a ledge too thin to round, whatever the width', () => {
    const stays: [string, number][] = [
      ['awake', 0.04],
      ['light', 0.1],
      ['deep', 0.08],
      ['light', 0.12],
      ['awake', 0.02],
      ['deep', 0.1],
      ['light', 0.06],
      ['awake', 0.01],
      ['deep', 0.09],
      ['light', 0.14],
      ['awake', 0.02],
      ['light', 0.1],
    ];
    const total = stays.reduce((sum, [, share]) => sum + share, 0);
    let start = 0;
    const segments = stays.map(([lane, share], index) => {
      const made = segment(String(index), lane, start, start + share / total);
      start = made.end;
      return made;
    });
    for (let width = 100; width <= 400; width += 7) {
      const { shells, joins } = hypnogramGeometry(lanes, segments, width);
      for (const join of joins) {
        const [xl, xr] = (join.path.match(/^M([\d.-]+) [\d.-]+H([\d.-]+)/) ?? []).slice(1).map(Number);
        for (const shell of shells.filter(s => s.ids.includes(join.from.id) || s.ids.includes(join.to.id))) {
          const ledges = [(xl ?? 0) - shell.rect.x, shell.rect.x + shell.rect.width - (xr ?? 0)];
          for (const ledge of ledges) expect(ledge <= 0.01 || ledge >= 1, `width ${width}, ledge ${ledge}`).toBe(true);
        }
      }
    }
  });
});

describe('every band', () => {
  it('stays inside both containers it joins, and fills nothing beside them, for any night at any width', () => {
    const four = [...lanes, { id: 'rem' }];
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    for (let night = 0; night < 40; night++) {
      const shares = Array.from({ length: 4 + Math.floor(random() * 14) }, () => 0.005 + random() ** 2);
      const total = shares.reduce((sum, share) => sum + share, 0);
      let start = 0;
      let last = '';
      const segments = shares.map((share, index) => {
        const lane = four.filter(({ id }) => id !== last)[Math.floor(random() * 3)]?.id ?? 'awake';
        last = lane;
        const made = segment(
          String(index),
          lane,
          start,
          start + share / total,
          index === shares.length - 1 && night % 3 === 0 ? { shape: 'point' as const, start: 1 } : {},
        );
        start = made.end;
        return made;
      });
      for (let width = 60; width <= 500; width += 11) {
        const { shells, joins } = hypnogramGeometry(four, segments, width);
        const rects = (path: string) =>
          [...path.matchAll(/M([\d.-]+) ([\d.-]+)H([\d.-]+)V([\d.-]+)H[\d.-]+Z/g)].map(match => {
            const [x0, y0, x1, y1] = match.slice(1).map(Number) as [number, number, number, number];
            return { x0: Math.min(x0, x1), x1: Math.max(x0, x1), y0: Math.min(y0, y1), y1: Math.max(y0, y1) };
          });
        const bands = joins.flatMap(join => rects(join.path).slice(0, 1));
        const covered = (x: number, y: number) =>
          shells.some(
            ({ rect }) => x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height,
          ) ||
          bands.some(band => x >= band.x0 && x <= band.x1 && y >= band.y0 && y <= band.y1) ||
          // the slit between two bands that run side by side, too close for a curve between them
          bands.some(p =>
            bands.some(
              q =>
                p.x1 <= x && x <= q.x0 && q.x0 - p.x1 <= 4.01 && y >= Math.max(p.y0, q.y0) && y <= Math.min(p.y1, q.y1),
            ),
          );
        for (const join of joins) {
          // Whatever else a join draws to fill between bands sits over a container or a band, never beside them.
          for (const piece of rects(join.path).slice(1)) {
            for (const fx of [0.1, 0.5, 0.9])
              for (const fy of [0.05, 0.5, 0.95]) {
                const [x, y] = [piece.x0 + (piece.x1 - piece.x0) * fx, piece.y0 + (piece.y1 - piece.y0) * fy];
                expect(covered(x, y), `night ${night}, width ${width}, fill at ${x},${y}`).toBe(true);
              }
          }
          const [xl = NaN, xr = NaN] = (join.path.match(/^M([\d.-]+) [\d.-]+H([\d.-]+)/) ?? []).slice(1).map(Number);
          for (const id of [join.from.id, join.to.id]) {
            const rect = shells.find(shell => shell.ids.includes(id))?.rect;
            if (!rect) throw new Error(`no container for ${id}`);
            const where = `night ${night}, width ${width}, band ${join.from.id}→${join.to.id}`;
            expect(xl, where).toBeGreaterThanOrEqual(rect.x - 0.01);
            expect(xr, where).toBeLessThanOrEqual(rect.x + rect.width + 0.01);
          }
        }
      }
    }
  });
});

describe('hypnogramFraction', () => {
  it('maps a pointer back onto the scale segments use, and hypnogramX maps it out again', () => {
    const { scale } = hypnogramGeometry(lanes, [segment('a', 'awake', 0, 1)], 204);

    expect(hypnogramFraction(scale, 2)).toBe(0);
    expect(hypnogramFraction(scale, 102)).toBe(0.5);
    expect(hypnogramFraction(scale, 500)).toBe(1);
    expect(hypnogramX(scale, 0.5)).toBe(102);
    expect(hypnogramScale(lanes, [segment('a', 'awake', 0, 1)], 204)).toEqual(scale);
  });

  it('reads the time under the pointer inside the stay under it, and the axis lines up, for any crowded history at any width', () => {
    let seed = 11;
    const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    for (let night = 0; night < 30; night++) {
      // Mostly one-second stays, with a few long ones between them.
      const lengths = Array.from({ length: 20 + Math.floor(random() * 180) }, () =>
        random() < 0.85 ? 1 : 30 + Math.floor(random() * 150),
      );
      const total = lengths.reduce((sum, length) => sum + length, 0);
      let start = 0;
      const stays = lengths.map((length, index) => {
        const made = segment(
          String(index),
          ['awake', 'light', 'deep'][index % 3] ?? 'awake',
          start / total,
          (start + length) / total,
        );
        start += length;
        return made;
      });
      for (const width of [120, 204, 333, 480]) {
        const { boxes, scale } = hypnogramGeometry(lanes, stays, width);
        const where = `night ${night}, width ${width}`;
        boxes.forEach((b, index) => {
          expect(b.x0, where).toBeGreaterThanOrEqual(boxes[index - 1]?.x1 ?? 2);
          expect(b.x1, where).toBeLessThanOrEqual(width - 2);
          expect(hypnogramX(scale, b.segment.start), where).toBeCloseTo(b.x0, 6);
          for (const share of [0.1, 0.5, 0.9]) {
            const x = b.x0 + (b.x1 - b.x0) * share;
            const at = hypnogramFraction(scale, x);
            expect(hypnogramSegmentAt(boxes, x)?.id, where).toBe(b.segment.id);
            expect(at, `${where}, stay ${b.segment.id}`).toBeGreaterThanOrEqual(b.segment.start - 1e-9);
            expect(at, `${where}, stay ${b.segment.id}`).toBeLessThanOrEqual(b.segment.end + 1e-9);
          }
        });
      }
    }
  });
});

describe('hypnogramSegmentAt', () => {
  const { boxes } = hypnogramGeometry(lanes, [segment('a', 'awake', 0, 0.25), segment('b', 'light', 0.5, 0.75)], 202);

  it('finds the segment under the pointer, or the nearest one', () => {
    expect(hypnogramSegmentAt(boxes, 20)?.id).toBe('a');
    expect(hypnogramSegmentAt(boxes, 60)?.id).toBe('a');
    expect(hypnogramSegmentAt(boxes, 95)?.id).toBe('b');
    expect(hypnogramSegmentAt(boxes, 200)?.id).toBe('b');
  });

  it('finds nothing in an empty chart', () => {
    expect(hypnogramSegmentAt([], 10)).toBeUndefined();
  });
});

describe('containers a band meets near their side', () => {
  it('share the room between the corner and the rounded join, whatever the width', () => {
    for (const width of [60, 120, 240, 400]) {
      const { shells } = hypnogramGeometry(
        lanes,
        [segment('a', 'awake', 0, 0.02), segment('b', 'deep', 0.02, 0.05), segment('c', 'awake', 0.05, 1)],
        width,
      );
      for (const { corners, rect } of shells) {
        for (const corner of corners) {
          expect(corner).toBeGreaterThanOrEqual(0);
          expect(corner).toBeLessThanOrEqual(Math.min(rect.radius, rect.height / 2));
        }
      }
      // The short container in the middle is joined on both sides: its top corners give way to the bands.
      expect(shells[1].corners[0] + shells[1].corners[1]).toBeLessThan(2 * shells[1].rect.radius);
    }
  });
});
