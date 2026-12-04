import type { HypnogramLane, HypnogramSegment } from './hypnogram-types';

/** Height of one lane, in px; `h-7` on the lane labels matches it. */
export const HYPNOGRAM_LANE_HEIGHT = 28;
const BLOCK = 16;
/** How far a segment's tinted container reaches past the segment. */
const PAD = 1;
/** Half the width of the band joining two containers. */
const BAND = 2.5;
/** Radius of the rounded joins where a band meets a container. */
const FILLET = 3;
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

export type HypnogramGeometry = {
  height: number;
  boxes: HypnogramBox[];
  shells: HypnogramShell[];
  joins: HypnogramJoin[];
};

const laneCenter = (lane: number) => lane * HYPNOGRAM_LANE_HEIGHT + HYPNOGRAM_LANE_HEIGHT / 2;
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));
const round = (value: number) => Math.round(value * 100) / 100;

function box(segment: HypnogramSegment, lane: number, width: number): HypnogramBox {
  const cy = laneCenter(lane);
  if (segment.shape === 'point') {
    const x = clamp(segment.start * width, POINT_SHELL, width - POINT_SHELL);
    return { segment, lane, x0: x, x1: x, cy, block: { x, y: cy, width: 0, height: 0, radius: 0 } };
  }
  const inner = width - 2 * PAD;
  const span = Math.min(inner, Math.max(MIN_WIDTH, (segment.end - segment.start) * inner));
  const x0 = clamp(PAD + segment.start * inner, PAD, width - PAD - span);
  const x1 = x0 + span;
  return { segment, lane, x0, x1, cy, block: { x: x0, y: cy - BLOCK / 2, width: span, height: BLOCK, radius: 4 } };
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

/** A concave corner filling the angle between a band's side and a container's edge. */
function fillet(x: number, y: number, dx: number, dy: number, r: number) {
  if (r <= 0.5) return '';
  const [ax, ay] = [round(x + dx * r), round(y)];
  const [bx, by] = [round(x), round(y + dy * r)];
  // Each corner turns the other way round, so the arc always bulges toward the corner's own angle.
  const sweep = dx * dy > 0 ? 1 : 0;
  return `M${ax} ${ay}L${round(x)} ${round(y)}L${bx} ${by}A${r} ${r} 0 0 ${sweep} ${ax} ${ay}Z`;
}

function join(a: HypnogramBox, aShell: HypnogramRect, b: HypnogramBox, bShell: HypnogramRect): HypnogramJoin {
  const left = Math.max(aShell.x, bShell.x);
  const right = Math.min(aShell.x + aShell.width, bShell.x + bShell.width);
  const xl = clamp(b.x0 - BAND, left, right - 2 * BAND);
  const xr = xl + 2 * BAND;
  const [upper, lower] = a.cy < b.cy ? [aShell, bShell] : [bShell, aShell];
  const top = upper.y + upper.height;
  const bottom = lower.y;
  // A join only rounds where the container's edge runs straight, past its own rounded corner.
  const room = (shell: HypnogramRect, side: 'left' | 'right') =>
    Math.min(FILLET, side === 'left' ? xl - shell.x - shell.radius : shell.x + shell.width - shell.radius - xr);
  const path = [
    `M${round(xl)} ${round(top)}H${round(xr)}V${round(bottom)}H${round(xl)}Z`,
    fillet(xl, top, -1, 1, room(upper, 'left')),
    fillet(xr, top, 1, 1, room(upper, 'right')),
    fillet(xl, bottom, -1, -1, room(lower, 'left')),
    fillet(xr, bottom, 1, -1, room(lower, 'right')),
  ].join('');
  return {
    from: a.segment,
    to: b.segment,
    x: xl + BAND,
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
      return lane === undefined ? [] : [box(segment, lane, width)];
    })
    .toSorted((a, b) => a.segment.start - b.segment.start);
  const shells: HypnogramShell[] = [];
  const shellOf: HypnogramRect[] = [];
  boxes.forEach((b, index) => {
    const rect = shellRect(b);
    const prev = boxes[index - 1];
    const open = shells.at(-1);
    // Segments that follow each other in one lane share a container, so its tint doesn't double up.
    if (prev && open && prev.lane === b.lane && b.segment.shape !== 'point' && prev.segment.shape !== 'point') {
      open.rect.width = Math.max(open.rect.x + open.rect.width, rect.x + rect.width) - open.rect.x;
      open.ids.push(b.segment.id);
      shellOf.push(open.rect);
    } else {
      shells.push({ segment: b.segment, ids: [b.segment.id], rect });
      shellOf.push(rect);
    }
  });
  const joins = boxes.flatMap((b, index) => {
    const prev = boxes[index - 1];
    const [prevShell, shell] = [shellOf[index - 1], shellOf[index]];
    return prev && prevShell && shell && prev.lane !== b.lane ? [join(prev, prevShell, b, shell)] : [];
  });
  return { height: lanes.length * HYPNOGRAM_LANE_HEIGHT, boxes, shells, joins };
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
