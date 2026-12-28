import { paint } from './style.js';

/** Vertical eighths, empty to full: index n is n/8 of a cell filled from the bottom. */
const rises = [' ', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
/** Horizontal eighths, empty to full: index n is n/8 of a cell filled from the left. */
const lefts = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉', '█'];

const clamp = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

/** One character per value, ▁ to █, scaled to `max` (default the largest value); null leaves a gap. */
export function sparkline(values: (number | null | undefined)[], max?: number): string {
  const numbers = values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  const top = max ?? Math.max(0, ...numbers);
  return values
    .map(value => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return ' ';
      if (top <= 0) return rises[1];
      return rises[1 + Math.round(clamp(value / top) * 7)];
    })
    .join('');
}

/** A bar `fraction` of `width` long, to an eighth of a cell; anything above zero shows at least a sliver. */
export function hbar(fraction: number, width: number): string {
  if (width <= 0) return '';
  const eighths = Math.round(clamp(fraction) * width * 8);
  if (!eighths) return fraction > 0 ? lefts[1]! : '';
  return '█'.repeat(Math.floor(eighths / 8)) + lefts[eighths % 8];
}

/** A painted bar on a faint track, exactly `width` wide. */
export function meter(fraction: number, width: number, color: string, track: string): string {
  const bar = hbar(fraction, width);
  const used = [...bar].length;
  return paint(bar, { color }) + paint('─'.repeat(Math.max(0, width - used)), { color: track });
}

export interface Segment {
  value: number;
  color: string;
}

/**
 * Splits `width` cells between segments by value (largest remainder), giving every non-zero segment
 * at least one cell while there are cells to give, so a single failure never rounds away.
 */
export function allocate(values: number[], width: number): number[] {
  const total = values.reduce((sum, value) => sum + Math.max(0, value), 0);
  if (total <= 0 || width <= 0) return values.map(() => 0);
  const exact = values.map(value => (Math.max(0, value) / total) * width);
  const cells = exact.map(Math.floor);
  let left = width - cells.reduce((sum, value) => sum + value, 0);
  const order = exact
    .map((value, index) => ({ index, rest: value - Math.floor(value) }))
    .sort((a, b) => b.rest - a.rest);
  for (const { index } of order) {
    if (left <= 0) break;
    cells[index]!++;
    left--;
  }
  // Lend a cell to each visible-but-empty segment from the widest one.
  for (let index = 0; index < values.length; index++) {
    if (values[index]! <= 0 || cells[index]! > 0) continue;
    const widest = cells.indexOf(Math.max(...cells));
    if (cells[widest]! <= 1) break;
    cells[widest]!--;
    cells[index] = 1;
  }
  return cells;
}

/** One bar split into colored segments by value. */
export function stackedBar(segments: Segment[], width: number): string {
  const cells = allocate(
    segments.map(segment => segment.value),
    width,
  );
  return segments.map((segment, index) => paint('█'.repeat(cells[index]!), { color: segment.color })).join('');
}

/**
 * A column chart `height` rows tall with one column per bucket, each column a stack of segments,
 * scaled to the tallest column (or `ceiling`) to an eighth of a cell. Empty columns keep a faint baseline.
 */
export function columnChart(buckets: Segment[][], height: number, baseline: string, ceiling?: number): string[] {
  const totals = buckets.map(segments => segments.reduce((sum, segment) => sum + Math.max(0, segment.value), 0));
  const max = ceiling ?? Math.max(0, ...totals);
  const rows: string[] = [];
  for (let row = 0; row < height; row++) {
    const floor = (height - 1 - row) * 8;
    let line = '';
    buckets.forEach((segments, index) => {
      const total = totals[index]!;
      const filled = max > 0 && total > 0 ? Math.max(1, Math.round((total / max) * height * 8)) : 0;
      if (filled <= floor) {
        line += row === height - 1 ? paint('·', { color: baseline }) : ' ';
        return;
      }
      // The cell's color is the segment its top edge reaches.
      const top = Math.min(filled, floor + 8);
      const reach = (top / filled) * total;
      let sum = 0;
      let color = segments.at(-1)?.color ?? baseline;
      for (const segment of segments) {
        sum += Math.max(0, segment.value);
        if (sum >= reach - 1e-9 && segment.value > 0) {
          color = segment.color;
          break;
        }
      }
      line += paint(rises[top - floor]!, { color });
    });
    rows.push(line);
  }
  return rows;
}

const brailleBits = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
];

/**
 * A line chart drawn in braille dots, two across and four down per cell, `width` by `height` cells.
 * Points are spread evenly left to right and joined; `fill` shades the area under the line.
 */
export function brailleChart(values: number[], width: number, height: number, fill = false): string[] {
  const dotsX = width * 2;
  const dotsY = height * 4;
  const grid: number[][] = Array.from({ length: height }, () => Array.from({ length: width }, () => 0));
  if (!values.length || width <= 0 || height <= 0) return grid.map(row => row.map(() => ' ').join(''));
  const max = Math.max(...values);
  const min = Math.min(0, ...values);
  const span = max - min || 1;
  const point = (index: number): [number, number] => [
    values.length === 1 ? Math.floor((dotsX - 1) / 2) : Math.round((index / (values.length - 1)) * (dotsX - 1)),
    Math.round((1 - (values[index]! - min) / span) * (dotsY - 1)),
  ];
  const dot = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= dotsX || y >= dotsY) return;
    grid[Math.floor(y / 4)]![Math.floor(x / 2)]! |= brailleBits[y % 4]![x % 2]!;
  };
  const heights = new Map<number, number>();
  const plot = (x: number, y: number) => {
    dot(x, y);
    heights.set(x, Math.min(heights.get(x) ?? Infinity, y));
  };
  let [x0, y0] = point(0);
  plot(x0, y0);
  for (let index = 1; index < values.length; index++) {
    const [x1, y1] = point(index);
    // Bresenham between consecutive points.
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let error = dx + dy;
    let x = x0;
    let y = y0;
    for (;;) {
      plot(x, y);
      if (x === x1 && y === y1) break;
      const twice = 2 * error;
      if (twice >= dy) {
        error += dy;
        x += sx;
      }
      if (twice <= dx) {
        error += dx;
        y += sy;
      }
    }
    [x0, y0] = [x1, y1];
  }
  if (fill)
    for (const [x, top] of heights)
      for (let y = top + 1; y < dotsY; y++) if ((x + y) % 2 === 0 || y === dotsY - 1) dot(x, y);
  return grid.map(row => row.map(bits => (bits ? String.fromCodePoint(0x2800 + bits) : ' ')).join(''));
}

/**
 * A bar placed on a timeline `width` cells wide: blank up to `start`, then filled to `end`, both
 * fractions of the whole. Always at least a sliver, so instant spans stay visible.
 */
export function waterfall(start: number, end: number, width: number): string {
  if (width <= 0) return '';
  const first = Math.min(width - 1, Math.floor(clamp(start) * width));
  const stop = Math.max(first * 8 + 1, Math.min(width * 8, Math.round(clamp(Math.max(start, end)) * width * 8)));
  const full = Math.floor(stop / 8) - first;
  const bar = '█'.repeat(Math.max(0, full)) + lefts[stop % 8];
  return (' '.repeat(first) + bar).padEnd(width);
}

/** Puts labels at their columns on one line of `width`, never overlapping; later labels give way. */
export function ruler(labels: { at: number; text: string }[], width: number): string {
  const cells = Array.from({ length: width }, () => ' ');
  let free = 0;
  for (const label of labels) {
    const start = Math.max(free, Math.min(width - label.text.length, Math.round(label.at)));
    if (start < free || start + label.text.length > width) continue;
    [...label.text].forEach((char, index) => (cells[start + index] = char));
    free = start + label.text.length + 1;
  }
  return cells.join('');
}

/** Nearest-rank percentile, or undefined for no values. */
export function percentile(values: number[], p: number): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

/** The same palette color for the same key, every render. */
export function colorFor(key: string, palette: string[]): string {
  let hash = 2166136261;
  for (const char of key) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
  return palette[Math.abs(hash) % palette.length] ?? palette[0]!;
}

/** A solid label, its color as the background, for statuses that should stand out. */
export const pill = (text: string, color: string) => paint(` ${text} `, { color, inverse: true, bold: true });

/** Groups items into `count` equal slices of the time range they cover, oldest first. */
export function buckets<T>(
  items: T[],
  time: (item: T) => number | undefined,
  count: number,
): { start: number; end: number; slices: T[][] } | undefined {
  const timed = items
    .map(item => ({ item, at: time(item) }))
    .filter((entry): entry is { item: T; at: number } => typeof entry.at === 'number' && Number.isFinite(entry.at));
  if (!timed.length || count <= 0) return undefined;
  const start = Math.min(...timed.map(entry => entry.at));
  const end = Math.max(...timed.map(entry => entry.at));
  const slices: T[][] = Array.from({ length: count }, () => []);
  for (const entry of timed) {
    const index =
      end === start ? count - 1 : Math.min(count - 1, Math.floor(((entry.at - start) / (end - start)) * count));
    slices[index]!.push(entry.item);
  }
  return { start, end, slices };
}
