import type { HypnogramLane, HypnogramSegment } from './hypnogram-types';

/** Height of one lane, in px; `h-7` on the lane labels matches it. */
export const HYPNOGRAM_LANE_HEIGHT = 28;
const BLOCK = 16;
/**
 * How far a segment's tinted container reaches past the segment, and half the width of the band
 * joining two containers: the band's sides line up with the containers' outer edges.
 */
const PAD = 2;
/** Radius of the rounded joins where a band meets a container. */
const FILLET = 4;
/** How close a band may come to a container's side before it runs flush along it instead. */
const SNAP = 3;
const MIN_WIDTH = 4;
const SHELL_RADIUS = 5;
/** Radius of a point's container; points keep this far from the plot's edges. */
const POINT_SHELL = 7;

export type HypnogramRect = { x: number; y: number; width: number; height: number; radius: number };

export type HypnogramBox = {
  segment: HypnogramSegment;
  lane: number;
  x0: number;
  x1: number;
  cy: number;
  block: HypnogramRect;
};

/** A tinted container around one segment, or around a run of segments that follow each other in one lane. */
export type HypnogramShell = {
  /** The first segment inside; the container takes its color. */
  segment: HypnogramSegment;
  ids: string[];
  rect: HypnogramRect;
  /** Corner radii, top-left, top-right, bottom-right, bottom-left: a band meeting a corner tightens it. */
  corners: [number, number, number, number];
  path: string;
};

/** The band from one segment's container to the next one's, in another lane. */
export type HypnogramJoin = {
  from: HypnogramSegment;
  to: HypnogramSegment;
  x: number;
  /** Where the band leaves `from`'s container and reaches `to`'s, for the gradient. */
  y0: number;
  y1: number;
  path: string;
};

/**
 * Where time falls across the plot: `x[i]` px is at `at[i]` (0 to 1), and straight in between. Bars and
 * axis labels are placed through it and the pointer is read back through it, so they always agree.
 */
export type HypnogramScale = { x: readonly number[]; at: readonly number[] };

export type HypnogramGeometry = {
  height: number;
  boxes: HypnogramBox[];
  shells: HypnogramShell[];
  joins: HypnogramJoin[];
  scale: HypnogramScale;
};

const laneCenter = (lane: number) => lane * HYPNOGRAM_LANE_HEIGHT + HYPNOGRAM_LANE_HEIGHT / 2;
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));
const round = (value: number) => Math.round(value * 100) / 100;

/** Positions land on a 1/1024 px grid: exact in binary, so bars laid end to end meet exactly. */
const GRID = 1024;
const snap = (value: number) => Math.round(value * GRID) / GRID;

function box(segment: HypnogramSegment, lane: number): HypnogramBox {
  const cy = laneCenter(lane);
  const block =
    segment.shape === 'point'
      ? { x: 0, y: cy, width: 0, height: 0, radius: 0 }
      : { x: 0, y: cy - BLOCK / 2, width: 0, height: BLOCK, radius: 4 };
  return { segment, lane, x0: 0, x1: 0, cy, block };
}

const byStart = (a: HypnogramSegment, b: HypnogramSegment) => a.start - b.start;

/** The segments drawn as bars, in the order they come. */
function barsOf(lanes: readonly HypnogramLane[], segments: readonly HypnogramSegment[]) {
  const known = new Set(lanes.map(lane => lane.id));
  return segments.filter(segment => known.has(segment.lane) && segment.shape !== 'point').toSorted(byStart);
}

type Piece = { start: number; end: number; bar: boolean; share: number; held: boolean };

/**
 * Lays the bars along the plot with the gaps between them, as one scale from time to px. Segments come
 * one at a time, so bars never overlap: one that starts before the last has ended starts where it ends.
 * A very short bar is held at a minimum width and the rest of the plot shrinks evenly to make room, so
 * everything stays in order on one scale and inside the plot. Bars held at their minimum take at most
 * half the plot: a long stay among many short ones keeps at least half its share.
 */
function layout(bars: readonly HypnogramSegment[], width: number): HypnogramScale {
  const inner = Math.max(0, width - 2 * PAD);
  const pieces: Piece[] = [];
  let time = 0;
  for (const segment of bars) {
    const start = Math.max(time, clamp(segment.start, 0, 1));
    const end = Math.max(start, clamp(segment.end, 0, 1));
    pieces.push({ start: time, end: start, bar: false, share: 0, held: false });
    pieces.push({ start, end, bar: true, share: 0, held: false });
    time = end;
  }
  pieces.push({ start: time, end: 1, bar: false, share: 0, held: false });
  for (const piece of pieces) piece.share = (piece.end - piece.start) * inner;
  const min = bars.length > 0 ? Math.floor(Math.min(MIN_WIDTH, inner / (2 * bars.length)) * GRID) / GRID : 0;
  // How much every piece not held at the minimum shrinks to make room for the ones that are.
  let shrink = 1;
  for (;;) {
    const free = pieces.reduce((sum, piece) => (piece.held ? sum : sum + piece.share), 0);
    const held = pieces.filter(piece => piece.held).length;
    shrink = free > 0 ? (inner - held * min) / free : 1;
    const short = pieces.filter(piece => piece.bar && !piece.held && piece.share * shrink < min);
    if (short.length === 0) break;
    for (const piece of short) piece.held = true;
  }
  const right = Math.max(PAD, width - PAD);
  const x = [PAD];
  const at = [0];
  let cursor = PAD;
  pieces.forEach((piece, index) => {
    cursor += piece.held ? min : piece.share * shrink;
    x.push(index === pieces.length - 1 ? right : Math.min(snap(cursor), right));
    at.push(piece.end);
  });
  return { x, at };
}

/** Reads `value` off one list of breakpoints onto the other, straight between them. */
function interpolate(from: readonly number[], to: readonly number[], value: number) {
  const v = clamp(value, from[0] ?? 0, from.at(-1) ?? 0);
  for (let index = 1; index < from.length; index++) {
    const [a0 = 0, a1 = 0, b0 = 0, b1 = 0] = [from[index - 1], from[index], to[index - 1], to[index]];
    if (v <= a1) return a1 > a0 ? b0 + ((v - a0) / (a1 - a0)) * (b1 - b0) : b0;
  }
  return to.at(-1) ?? 0;
}

/** Where a time `at` (0 to 1) falls across the plot, in px. */
export function hypnogramX(scale: HypnogramScale, at: number) {
  return interpolate(scale.at, scale.x, at);
}

/** Where `x` px falls in time, from 0 to 1: always inside the segment drawn there. */
export function hypnogramFraction(scale: HypnogramScale, x: number) {
  return interpolate(scale.x, scale.at, x);
}

/** The scale the plot lays its segments out on, for anything that lines up with them, e.g. the axis. */
export function hypnogramScale(
  lanes: readonly HypnogramLane[],
  segments: readonly HypnogramSegment[],
  width: number,
): HypnogramScale {
  return layout(barsOf(lanes, segments), width);
}

function shellRect(b: HypnogramBox): HypnogramRect {
  if (b.segment.shape === 'point') {
    return {
      x: b.x0 - POINT_SHELL,
      y: b.cy - POINT_SHELL,
      width: 2 * POINT_SHELL,
      height: 2 * POINT_SHELL,
      radius: POINT_SHELL,
    };
  }
  return {
    x: b.x0 - PAD,
    y: b.cy - BLOCK / 2 - PAD,
    width: b.x1 - b.x0 + 2 * PAD,
    height: BLOCK + 2 * PAD,
    radius: SHELL_RADIUS,
  };
}

/**
 * A concave corner filling the angle between a band's side at `x` and a container's edge at `y`,
 * reaching `dx` away from the band and `dy` away from the container. It also reaches `r` back
 * into the container, so it covers the container's own rounded corner.
 */
function fillet(x: number, y: number, dx: number, dy: number, r: number) {
  if (r <= 0.5) return '';
  const sweep = dx * dy < 0 ? 1 : 0;
  const [xo, yi, yo] = [round(x + dx * r), round(y - dy * r), round(y + dy * r)];
  return `M${round(x)} ${yi}L${xo} ${yi}L${xo} ${round(y)}A${r} ${r} 0 0 ${sweep} ${round(x)} ${yo}Z`;
}

/** A rect with its own radius at each corner, as an SVG path. */
function roundedRect({ x, y, width, height }: HypnogramRect, corners: readonly number[]) {
  const [tl = 0, tr = 0, br = 0, bl = 0] = corners.map(c => Math.max(0, Math.min(c, width / 2, height / 2)));
  const arc = (c: number, dx: number, dy: number) =>
    c > 0 ? `a${round(c)} ${round(c)} 0 0 1 ${round(dx)} ${round(dy)}` : '';
  return [
    `M${round(x + tl)} ${round(y)}H${round(x + width - tr)}`,
    arc(tr, tr, tr),
    `V${round(y + height - br)}`,
    arc(br, -br, br),
    `H${round(x + bl)}`,
    arc(bl, -bl, -bl),
    `V${round(y + tl)}`,
    arc(tl, tl, -tl),
    'Z',
  ].join('');
}

type Placed = {
  a: HypnogramBox;
  b: HypnogramBox;
  upper: HypnogramShell;
  lower: HypnogramShell;
  xl: number;
  xr: number;
};

function place(a: HypnogramBox, aShell: HypnogramShell, b: HypnogramBox, bShell: HypnogramShell): Placed {
  // A band only ever runs where both containers are, so it can never poke out past either one. When
  // they overlap by less than a band, the containers grow toward each other until it fits (a point's
  // round container stays put; the bar beside it grows instead).
  const span = (rect: HypnogramRect) => [rect.x, rect.x + rect.width] as const;
  const isRound = (shell: HypnogramShell) => shell.rect.radius >= shell.rect.height / 2;
  let lo = Math.max(span(aShell.rect)[0], span(bShell.rect)[0]);
  let hi = Math.min(span(aShell.rect)[1], span(bShell.rect)[1]);
  if (hi - lo < 2 * PAD) {
    const need = 2 * PAD - (hi - lo);
    const [first, second] = span(aShell.rect)[1] === hi ? [aShell, bShell] : [bShell, aShell];
    const grow = isRound(first) ? [0, need] : isRound(second) ? [need, 0] : [need / 2, need / 2];
    first.rect.width += grow[0] ?? 0;
    second.rect.x -= grow[1] ?? 0;
    second.rect.width += grow[1] ?? 0;
    lo = Math.max(span(aShell.rect)[0], span(bShell.rect)[0]);
    hi = Math.min(span(aShell.rect)[1], span(bShell.rect)[1]);
  }
  // Into a point the band runs straight down its middle; otherwise it starts where the next segment does.
  const anchor = (a.segment.shape === 'point' && b.segment.shape !== 'point' ? a : b).x0 - PAD;
  let xl = clamp(anchor, lo, hi - 2 * PAD);
  let xr = xl + 2 * PAD;
  // A band a hair away from a container's side would leave a ledge there too small to round: widen
  // the band to run flush along that side instead, still inside both containers.
  for (const shell of [aShell, bShell]) {
    if (isRound(shell)) continue;
    const [side0, side1] = span(shell.rect);
    if (side0 < xl && xl - side0 < SNAP && side0 >= lo) xl = side0;
    if (side1 > xr && side1 - xr < SNAP && side1 <= hi) xr = side1;
  }
  const [upper, lower] = a.cy < b.cy ? [aShell, bShell] : [bShell, aShell];
  return { a, b, upper, lower, xl, xr };
}

const middle = ({ rect }: HypnogramShell) => rect.y + rect.height / 2;

function join({ a, b, upper, lower, xl, xr }: Placed, all: readonly Placed[]): HypnogramJoin {
  const top = upper.rect.y + upper.rect.height;
  const bottom = lower.rect.y;
  // Beside the band the rounded join takes the room up to the next thing along the container's edge.
  // Another band there: the two joins meet halfway, in one smooth curve. The container's side: its own
  // rounded corner and the join share the room, so the two curves meet smoothly however short it is.
  const side = (shell: HypnogramShell, edge: number, dy: 1 | -1, dir: 1 | -1) => {
    const { rect } = shell;
    // A point's round container has no edge to run along; the band meets it plainly.
    if (rect.radius >= rect.height / 2) return '';
    const x = dir < 0 ? xl : xr;
    const neighbours = all
      .filter(other => (dy > 0 ? other.upper : other.lower) === shell && other.xl !== xl)
      .map(other => ({ other, gap: dir < 0 ? xl - other.xr : other.xl - xr }))
      .filter(({ gap }) => gap >= 0)
      .sort((p, q) => p.gap - q.gap);
    const [nearest] = neighbours;
    if (nearest) {
      const { other, gap } = nearest;
      // Too close for a curve between them: fill the gap, so the two bands read as one instead of a slit.
      if (gap <= 0.5) return '';
      if (gap < FILLET) {
        const [x0, x1] = dir < 0 ? [xl - gap, xl] : [xr, xr + gap];
        // Only as far as both bands run: past the shorter one there is no slit, only open space.
        const y0 = Math.max(middle(upper), middle(other.upper));
        const y1 = Math.min(middle(lower), middle(other.lower));
        if (y1 <= y0) return '';
        return `M${round(x0)} ${round(y0)}H${round(x1)}V${round(y1)}H${round(x0)}Z`;
      }
      return fillet(x, edge, dir, dy, Math.min(FILLET, gap / 2));
    }
    const room = Math.max(0, dir < 0 ? xl - rect.x : rect.x + rect.width - xr);
    const corner = dy > 0 ? (dir < 0 ? 3 : 2) : dir < 0 ? 0 : 1;
    const share = room >= SHELL_RADIUS + FILLET ? 1 : room / (SHELL_RADIUS + FILLET);
    shell.corners[corner] = Math.min(shell.corners[corner] ?? SHELL_RADIUS, SHELL_RADIUS * share);
    return fillet(x, edge, dir, dy, FILLET * share);
  };
  const path = [
    `M${round(xl)} ${round(upper.rect.y + upper.rect.height / 2)}H${round(xr)}V${round(lower.rect.y + lower.rect.height / 2)}H${round(xl)}Z`,
    side(upper, top, 1, -1),
    side(upper, top, 1, 1),
    side(lower, bottom, -1, -1),
    side(lower, bottom, -1, 1),
  ].join('');
  return {
    from: a.segment,
    to: b.segment,
    x: (xl + xr) / 2,
    y0: a.cy < b.cy ? top : bottom,
    y1: a.cy < b.cy ? bottom : top,
    path,
  };
}

/** Lays the segments out in a plot `width` px wide: blocks, the containers around them, and the bands between. */
export function hypnogramGeometry(
  lanes: readonly HypnogramLane[],
  segments: readonly HypnogramSegment[],
  width: number,
): HypnogramGeometry {
  const laneOf = new Map(lanes.map((lane, index) => [lane.id, index]));
  const boxes = segments
    .flatMap(segment => {
      const lane = laneOf.get(segment.lane);
      return lane === undefined ? [] : [box(segment, lane)];
    })
    .toSorted((a, b) => byStart(a.segment, b.segment));
  const scale = layout(barsOf(lanes, segments), width);
  let nth = 0;
  for (const b of boxes) {
    if (b.segment.shape === 'point') {
      b.x0 = b.x1 = b.block.x = clamp(hypnogramX(scale, b.segment.start), POINT_SHELL, width - POINT_SHELL);
      continue;
    }
    // The scale runs gap, bar, gap, bar, …, gap: bar n spans breakpoints 2n + 1 to 2n + 2.
    b.x0 = b.block.x = scale.x[2 * nth + 1] ?? PAD;
    b.x1 = scale.x[2 * nth + 2] ?? b.x0;
    b.block.width = b.x1 - b.x0;
    nth++;
  }
  // A point sits over the bar it follows or leads into, even across a gap in the data, so the band
  // between them always lands inside both containers instead of hanging beside one.
  boxes.forEach((b, index) => {
    if (b.segment.shape !== 'point') return;
    const bar = [boxes[index - 1], boxes[index + 1]].find(
      other => other && other.segment.shape !== 'point' && other.lane !== b.lane,
    );
    if (!bar) return;
    const lo = Math.max(bar.x0, POINT_SHELL);
    const hi = Math.min(bar.x1, width - POINT_SHELL);
    const x = lo <= hi ? clamp(b.x0, lo, hi) : clamp(b.x0, bar.x0, bar.x1);
    b.x0 = b.x1 = x;
    b.block.x = x;
  });
  const shells: HypnogramShell[] = [];
  const shellOf: HypnogramShell[] = [];
  boxes.forEach((b, index) => {
    const rect = shellRect(b);
    const prev = boxes[index - 1];
    const open = shells.at(-1);
    // Segments that follow each other in one lane share a container, so its tint doesn't double up.
    if (prev && open && prev.lane === b.lane && b.segment.shape !== 'point' && prev.segment.shape !== 'point') {
      open.rect.width = Math.max(open.rect.x + open.rect.width, rect.x + rect.width) - open.rect.x;
      open.ids.push(b.segment.id);
      shellOf.push(open);
    } else {
      const shell: HypnogramShell = {
        segment: b.segment,
        ids: [b.segment.id],
        rect,
        corners: [rect.radius, rect.radius, rect.radius, rect.radius],
        path: '',
      };
      shells.push(shell);
      shellOf.push(shell);
    }
  });
  const placed = boxes.flatMap((b, index) => {
    const prev = boxes[index - 1];
    const [prevShell, shell] = [shellOf[index - 1], shellOf[index]];
    return prev && prevShell && shell && prev.lane !== b.lane ? [place(prev, prevShell, b, shell)] : [];
  });
  const joins = placed.map(band => join(band, placed));
  for (const shell of shells) shell.path = roundedRect(shell.rect, shell.corners);
  return { height: lanes.length * HYPNOGRAM_LANE_HEIGHT, boxes, shells, joins, scale };
}

/** The segment under `x` px, or the nearest one across. */
export function hypnogramSegmentAt(boxes: readonly HypnogramBox[], x: number): HypnogramSegment | undefined {
  let best: { segment: HypnogramSegment; distance: number } | undefined;
  for (const b of boxes) {
    const distance = x < b.x0 ? b.x0 - x : x > b.x1 ? x - b.x1 : 0;
    // On a tie the later segment wins: where one stay ends the next begins.
    if (!best || distance <= best.distance) best = { segment: b.segment, distance };
  }
  return best?.segment;
}
