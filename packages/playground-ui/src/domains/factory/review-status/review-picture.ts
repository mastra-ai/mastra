import {
  contour,
  conveyorTicket,
  drawingPose,
  factoryPaths,
  mix,
  project,
  segments,
  smooth,
} from '../illustration/onboarding-drawing';
import type { Point, Surface } from '../illustration/onboarding-drawing';

/**
 * The line factory Factory shows on a pull request, on the geometry of the onboarding factory. It works while a review
 * runs; the finished review shows the last ticket coming out and standing up as the verdict: a green check on the way
 * out, or a red return arrow back at the entrance. The merge risk is not part of it (see `merge-risk-meter.ts`).
 */
export const REVIEW_PICTURE = {
  /** Display size in CSS pixels; the files are drawn at twice that. */
  width: 204,
  height: 154,
  scale: 2,
  fps: 16,
} as const;

export const REVIEW_PICTURE_STATES = ['working', 'approved', 'changes'] as const;
export type ReviewPictureState = (typeof REVIEW_PICTURE_STATES)[number];
export const REVIEW_ASSET_THEMES = ['light', 'dark'] as const;
export type ReviewAssetTheme = (typeof REVIEW_ASSET_THEMES)[number];
/** `neutral` reads on any background, for a picture that can't know the reader's theme. */
export type ReviewPictureTheme = ReviewAssetTheme | 'neutral';

/** Seconds of animation. `working` loops without a seam; a verdict plays once and holds its last frame. */
export const REVIEW_PICTURE_SECONDS: Record<ReviewPictureState, number> = {
  working: 2.5,
  approved: 2.25,
  changes: 2.25,
};

const PALETTES = {
  light: {
    line: '#7d8691',
    soft: '#c3c9d0',
    ink: '#59636e',
    lamp: '#e8a33a',
    approved: { face: '#1a7f37', side: '#116329' },
    changes: { face: '#d1242f', side: '#a40e26' },
  },
  dark: {
    line: '#9aa2ad',
    soft: '#474e57',
    ink: '#c6ccd4',
    lamp: '#ffb84d',
    approved: { face: '#2ea043', side: '#1a7431' },
    changes: { face: '#e5484d', side: '#a8323a' },
  },
  neutral: {
    line: '#7d8691',
    soft: '#7d869180',
    ink: '#6e7781',
    lamp: '#d4912a',
    approved: { face: '#238636', side: '#176329' },
    changes: { face: '#da3633', side: '#a8323a' },
  },
} as const satisfies Record<ReviewPictureTheme, unknown>;

/** The onboarding drawing's units to picture pixels. */
const DRAWING_SCALE = 0.6;
const DRAWING_X = -19.4;
const DRAWING_Y = -20.8;
const LINE_WIDTH = 1.15 / DRAWING_SCALE;
/** Belts, as `conveyorTicket` numbers them. */
const ENTRY_BELT = 0;
const EXIT_BELT = 1;
/** Where on its belt the last ticket stops, and when it starts standing up. */
const EXIT_STOP = 0.86;
const ENTRY_STOP = 0.1;
const STAND_AT = 1.15;
const STAND_SECONDS = 0.75;
const MARK_AT = 1.6;
const MARK_SECONDS = 0.6;

const clamp = (value: number) => Math.max(0, Math.min(1, value));
const ramp = (from: number, to: number, value: number) => smooth((value - from) / (to - from));
const easeInOut = (value: number) => {
  const t = clamp(value);
  return t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
};
/** Eases out slightly past 1 and settles, so the ticket lands like an object. */
const settle = (value: number) => {
  const t = clamp(value) - 1;
  return 1 + 2.25 * t ** 3 + 1.25 * t ** 2;
};

type World = readonly [number, number, number];

/** `factoryPaths.ticketsVisible` as one region. Its polygons wind both ways, which would cut holes where they overlap. */
function ticketRegion(): Path2D {
  const region = new Path2D();
  for (const path of factoryPaths.ticketsVisible.flatMap(shape => shape.split(/(?=M)/))) {
    const points = [...path.matchAll(/(-?[\d.e-]+),(-?[\d.e-]+)/g)].map((m): Point => [Number(m[1]), Number(m[2])]);
    const area = points.reduce((sum, [x, y], i) => {
      const [nextX, nextY] = points[(i + 1) % points.length] ?? [x, y];
      return sum + x * nextY - nextX * y;
    }, 0);
    const wound = area < 0 ? points.toReversed() : points;
    region.addPath(new Path2D(`M${wound.map(point => point.join(',')).join('L')}Z`));
  }
  return region;
}

/** The moments to draw, in seconds. A verdict includes its last moment; the loop leaves out the one that equals its first. */
export const reviewPictureFrames = (state: ReviewPictureState): number[] =>
  Array.from(
    { length: REVIEW_PICTURE_SECONDS[state] * REVIEW_PICTURE.fps + (state === 'working' ? 0 : 1) },
    (_, frame) => frame / REVIEW_PICTURE.fps,
  );

/** Draws the picture at `seconds`, in CSS pixels on a transparent canvas. */
export function drawReviewPicture(
  ctx: CanvasRenderingContext2D,
  seconds: number,
  state: ReviewPictureState,
  theme: ReviewPictureTheme,
) {
  const colors = PALETTES[theme];
  const working = state === 'working';
  const cycle = seconds / REVIEW_PICTURE_SECONDS.working;
  const visibleTickets = ticketRegion();

  const stroke = (path: Path2D, color: string) => {
    ctx.strokeStyle = color;
    ctx.stroke(path);
  };
  /** Clears what is behind a surface, so nearer surfaces hide farther ones without painting a background. */
  const cut = (path: Path2D) => {
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = '#000000';
    ctx.fill(path);
    ctx.globalCompositeOperation = 'source-over';
  };
  const surface = (path: Path2D, marks?: Path2D) => {
    cut(path);
    stroke(path, colors.line);
    if (marks) stroke(marks, colors.line);
  };

  const drawSmoke = () => {
    const [x, y] = project([38, -26, 96]);
    const rings = 3;
    for (let ring = 0; ring < rings; ring++) {
      // After the work the chimney finishes its last rings and stops.
      const rise = ((working ? cycle : Math.min(seconds, 1.6) / REVIEW_PICTURE_SECONDS.working) + ring / rings) % 1;
      const opacity = ramp(0, 0.12, rise) * (1 - ramp(0.45, 1, rise)) * (working ? 1 : 1 - ramp(0.5, 1.5, seconds));
      if (opacity < 0.02) continue;
      ctx.globalAlpha = opacity;
      ctx.beginPath();
      ctx.arc(x + Math.sin(rise * 3.4 + 0.3) * 5 + rise * 13, y + 3 - rise * 30, mix(2, 7, rise), 0, Math.PI * 2);
      ctx.strokeStyle = colors.line;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  };

  /** The two marks on the wall are the work light: amber runs along them while the factory works. */
  const drawWallLight = (height: number, offset: number) => {
    const from = project([3, 40, height]);
    const to = project([32, 40, height]);
    const line = (start: number, end: number, color: string) => {
      ctx.beginPath();
      ctx.moveTo(mix(from[0], to[0], start), mix(from[1], to[1], start));
      ctx.lineTo(mix(from[0], to[0], end), mix(from[1], to[1], end));
      ctx.strokeStyle = color;
      ctx.lineWidth = LINE_WIDTH * 1.6;
      ctx.stroke();
      ctx.lineWidth = LINE_WIDTH;
    };
    line(0, 1, colors.soft);
    if (!working) return;
    const run = ((cycle + offset) % 1) * 1.6;
    const [start, end] = [easeInOut(run - 0.6), easeInOut(run)];
    if (end > start) line(start, end, colors.lamp);
  };

  const drawTicket = (ticket: Surface, opacity = 1) => {
    const outline = new Path2D(contour(ticket.outline));
    ctx.save();
    ctx.clip(visibleTickets);
    ctx.globalAlpha = opacity;
    cut(outline);
    stroke(outline, colors.ink);
    stroke(new Path2D(segments(ticket.marks)), colors.ink);
    ctx.restore();
  };

  const drawTickets = () => {
    if (working) {
      // Two tickets per belt, half a belt apart, so the loop only has to cover half of the way.
      for (const [belt, offset] of [
        [ENTRY_BELT, 0],
        [ENTRY_BELT, 0.5],
        [EXIT_BELT, 0.25],
        [EXIT_BELT, 0.75],
      ] as const) {
        const phase = (cycle / 2 + offset) % 1;
        drawTicket(conveyorTicket(belt, phase), ramp(0, 0.1, phase) * (1 - ramp(0.9, 1, phase)));
      }
    } else if (seconds < STAND_AT) {
      const travel = easeInOut(seconds / STAND_AT);
      drawTicket(
        state === 'approved'
          ? conveyorTicket(EXIT_BELT, mix(0, EXIT_STOP, travel))
          : conveyorTicket(ENTRY_BELT, mix(1, ENTRY_STOP, travel)),
      );
    }
  };

  /** The last ticket stands up at the end of its belt and shows the verdict. */
  const drawSign = (verdict: 'approved' | 'changes') => {
    const out = verdict === 'approved';
    const progress = clamp((seconds - STAND_AT) / STAND_SECONDS);
    const rise = settle(progress);
    const angle = (Math.min(rise, 1.06) * Math.PI) / 2;
    const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
    // Starts as the ticket `conveyorTicket` left on the belt, so nothing jumps when it stands up.
    const width = mix(34, 60, rise);
    const height = mix(28, 52, rise);
    const thickness = mix(out ? 6 : 3, 8, rise);
    // The bottom edge stays on the belt. `right` follows the reading direction, `up` the edge that lifts, and `normal`
    // where the face looks.
    const base: World = out
      ? [mix(19 + 92 * EXIT_STOP + 28, 130, rise), 9, mix(13, 7, rise)]
      : [-31, mix(112 - 116 * ENTRY_STOP + 28, 127, rise), mix(10, 7, rise)];
    const right: World = out ? [0, -1, 0] : [1, 0, 0];
    const up: World = out ? [-cos, 0, sin] : [0, -cos, sin];
    const normal: World = out ? [sin, 0, cos] : [0, sin, cos];
    const corner = (x: number, y: number, depth: number) => {
      const axis = (i: 0 | 1 | 2) =>
        base[i] + right[i] * x * width + up[i] * y * height + normal[i] * depth * thickness;
      return project([axis(0), axis(1), axis(2)]);
    };
    const face = new Path2D();
    face.roundRect(0, 0, 100, 100, mix(8, 15, clamp(rise)));
    /** Runs `paint` with the sign's face, `depth` behind its front, as a 100 × 100 square. */
    const onFace = (depth: number, paint: () => void) => {
      const [topLeft, topRight, bottomLeft] = [corner(-0.5, 1, depth), corner(0.5, 1, depth), corner(-0.5, 0, depth)];
      ctx.save();
      ctx.transform(
        (topRight[0] - topLeft[0]) / 100,
        (topRight[1] - topLeft[1]) / 100,
        (bottomLeft[0] - topLeft[0]) / 100,
        (bottomLeft[1] - topLeft[1]) / 100,
        topLeft[0],
        topLeft[1],
      );
      paint();
      ctx.restore();
    };
    // Stacked faces make the edge, which keeps the corners round at every angle.
    const layers = 9;
    for (let layer = layers; layer >= 0; layer--) onFace(-layer / layers, () => cut(face));
    for (let layer = layers; layer >= 0; layer--)
      onFace(-layer / layers, () => {
        ctx.fillStyle = layer === 0 ? colors[verdict].face : colors[verdict].side;
        ctx.fill(face);
      });
    const drawn = (seconds - MARK_AT) / MARK_SECONDS;
    onFace(0, () => {
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 12;
      const write = (path: string, length: number, amount: number) => {
        if (amount <= 0) return;
        ctx.setLineDash([length * easeInOut(amount), 999]);
        ctx.stroke(new Path2D(path));
      };
      if (out) {
        write('M25 53L43 70L76 33', 74.5, drawn);
      } else {
        write('M42 73H58A17 17 0 0 0 58 39H28', 99.4, drawn * 1.35);
        write('M28 39L42 25', 19.8, drawn * 3 - 2);
        write('M28 39L42 53', 19.8, drawn * 3 - 2);
      }
    });
  };

  ctx.clearRect(0, 0, REVIEW_PICTURE.width, REVIEW_PICTURE.height);
  ctx.save();
  ctx.translate(DRAWING_X, DRAWING_Y);
  ctx.scale(DRAWING_SCALE, DRAWING_SCALE);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.lineWidth = LINE_WIDTH;
  drawSmoke();
  surface(new Path2D(factoryPaths.chimney));
  surface(new Path2D(factoryPaths.chimneyCap));
  cut(new Path2D(factoryPaths.recess));
  stroke(new Path2D(factoryPaths.jambs), colors.line);
  surface(new Path2D(factoryPaths.wall));
  drawWallLight(23, 0);
  drawWallLight(15, 0.35);
  cut(new Path2D(factoryPaths.belts));
  stroke(new Path2D(factoryPaths.beltEdges), colors.line);
  drawTickets();
  for (const roof of drawingPose('factory', 'shared').surfaces.slice(0, 3))
    surface(new Path2D(contour(roof.outline)), new Path2D(segments(roof.marks)));
  if (state !== 'working' && seconds >= STAND_AT) drawSign(state);
  ctx.restore();
}
