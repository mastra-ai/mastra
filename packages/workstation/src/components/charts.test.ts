import { describe, expect, it } from 'vitest';
import {
  allocate,
  brailleChart,
  buckets,
  colorFor,
  columnChart,
  hbar,
  percentile,
  ruler,
  sparkline,
  stackedBar,
  waterfall,
} from './charts.js';

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

describe('charts', () => {
  it('draws a sparkline scaled to its largest value, with gaps for missing values', () => {
    expect(sparkline([0, 1, 2, 4, 8])).toBe('▁▂▃▅█');
    expect(sparkline([2, null, 2])).toBe('█ █');
    expect(sparkline([0, 0])).toBe('▁▁');
  });

  it('draws bars to an eighth of a cell and never rounds a non-zero value away', () => {
    expect(hbar(1, 4)).toBe('████');
    expect(hbar(0.5, 3)).toBe('█▌');
    expect(hbar(0.001, 10)).toBe('▏');
    expect(hbar(0, 10)).toBe('');
  });

  it('gives every non-zero segment at least one cell', () => {
    expect(allocate([99, 1], 10)).toEqual([9, 1]);
    expect(allocate([5, 5], 10)).toEqual([5, 5]);
    expect(allocate([0, 0], 10)).toEqual([0, 0]);
    expect(
      plain(
        stackedBar(
          [
            { value: 3, color: '#00ff00' },
            { value: 1, color: '#ff0000' },
          ],
          8,
        ),
      ),
    ).toBe('████████');
  });

  it('stacks columns to the tallest bucket and keeps a baseline under empty ones', () => {
    const rows = columnChart(
      [[{ value: 4, color: '#00ff00' }], [], [{ value: 2, color: '#00ff00' }]],
      2,
      '#333333',
    ).map(plain);
    expect(rows).toEqual(['█  ', '█·█']);
  });

  it('places waterfall bars at their offset and keeps instant spans visible', () => {
    expect(waterfall(0, 1, 8)).toBe('████████');
    expect(waterfall(0.5, 1, 8)).toBe('    ████');
    expect(waterfall(0.25, 0.25, 8)).toBe('  ▏     ');
    expect(waterfall(0, 0.5, 8)).toBe('████    ');
  });

  it('draws braille lines that rise with the values', () => {
    const [top, bottom] = brailleChart([0, 10], 2, 2);
    expect(top!.trim()).not.toBe('');
    expect(bottom!.trim()).not.toBe('');
    expect(brailleChart([], 3, 1)).toEqual(['   ']);
  });

  it('lays labels on a ruler without overlap', () => {
    expect(
      ruler(
        [
          { at: 0, text: '0s' },
          { at: 8, text: '12s' },
        ],
        11,
      ),
    ).toBe('0s      12s');
    expect(
      ruler(
        [
          { at: 0, text: 'start' },
          { at: 2, text: 'x' },
        ],
        8,
      ),
    ).toBe('start x ');
  });

  it('computes nearest-rank percentiles', () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([5, 1, 3, 2, 4], 95)).toBe(5);
    expect(percentile([], 50)).toBeUndefined();
  });

  it('keeps colors stable per key', () => {
    const palette = ['#1', '#2', '#3'];
    expect(colorFor('Charlie', palette)).toBe(colorFor('Charlie', palette));
  });

  it('buckets items over the range they cover', () => {
    const result = buckets([0, 5, 10], value => value, 2)!;
    expect(result.slices).toEqual([[0], [5, 10]]);
    expect(buckets([], value => value, 2)).toBeUndefined();
  });
});
