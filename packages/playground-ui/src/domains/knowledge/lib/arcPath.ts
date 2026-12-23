type Point = { x: number; y: number };

/** How far the arc bows out, as a share of the distance travelled. */
const BOW = 0.4;
/** Points along the arc; enough that the keyframes read as a curve, not a bent line. */
const STEPS = 12;

/**
 * Points along a gentle arc from `from` to `to`, bowing to the left of the direction of travel. Two circles that
 * swap places travel in opposite directions, so they bow to opposite sides and pass each other instead of
 * crossing.
 */
export function arcPoints(from: Point, to: Point): Point[] {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const control = { x: (from.x + to.x) / 2 - dy * BOW, y: (from.y + to.y) / 2 + dx * BOW };
  return Array.from({ length: STEPS + 1 }, (_, step) => {
    const t = step / STEPS;
    const a = (1 - t) * (1 - t);
    const b = 2 * (1 - t) * t;
    const c = t * t;
    return { x: a * from.x + b * control.x + c * to.x, y: a * from.y + b * control.y + c * to.y };
  });
}
