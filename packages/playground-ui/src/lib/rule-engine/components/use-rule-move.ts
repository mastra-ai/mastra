import * as React from 'react';

import type { RuleGroup } from '../types';
import { getNode, moveNode } from './rule-tree';
import type { RulePath } from './rule-tree';
import { overlaySurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

/** How far the pointer travels before a press on a grip becomes a move, so a click still opens the grip's menu. */
const MOVE_THRESHOLD = 4;
/** Within this distance of the scroller's top or bottom the pointer scrolls it, up to `SCROLL_STEP` px a frame. */
const SCROLL_EDGE = 48;
const SCROLL_STEP = 16;
// Keeps a touch on the grip from panning the page instead of moving the row.
const GRIP_STYLE: React.CSSProperties = { touchAction: 'none' };

/** A gap a row can land in: position `index` of the group at `group`, both read before the move. */
export type RuleDropZone = { group: RulePath; index: number };
export const dropZoneKey = ({ group, index }: RuleDropZone) => [...group, index].join('.');

/**
 * Where a drop lands, worked out against the rule as it is at release, so a change made mid-drag (an undo, the owner
 * updating the rule) is kept. `dragged` is the dragged node as it was when the drag began; when the node at `path` no
 * longer matches it, the row moved or changed under the pointer and the drop does nothing. Matched by value, because
 * an owner that copies the rule hands back new objects for unchanged nodes.
 */
export function dropResult(
  root: RuleGroup | undefined,
  path: RulePath,
  dragged: string,
  zone: RuleDropZone,
  maxDepth: number,
) {
  if (!root || JSON.stringify(getNode(root, path)) !== dragged) return undefined;
  return moveNode(root, path, zone.group, zone.index, maxDepth);
}

type Point = { x: number; y: number };

type Move = {
  path: RulePath;
  pointerId: number;
  handle: HTMLElement;
  origin: Point;
  pointer: Point;
  started: boolean;
  row?: HTMLElement;
  ghost?: HTMLElement;
  /** The dragged node as it was when the drag began, to tell at release whether it changed. */
  dragged: string;
  /**
   * The zone lines this row may land in. Only the elements are kept: a rule added mid-drag shifts the position a line
   * stands for, so the drop reads it from the highlighted line at release.
   */
  zones: HTMLElement[];
  over?: HTMLElement;
  frame?: number;
  onKeyDown?: (event: KeyboardEvent) => void;
};

/** Gap between the pointer and the floating copy's top, so the line at the pointer stays in view. */
const GHOST_BELOW_POINTER = 12;

/**
 * A copy of the row on a floating surface that hangs below the pointer and moves only up and down, as the rows do;
 * the row itself stays in place, dimmed.
 */
function createGhost(row: HTMLElement) {
  const copy = row.cloneNode(true);
  if (!(copy instanceof HTMLElement)) return undefined;
  const rect = row.getBoundingClientRect();
  copy.querySelectorAll('[data-rule-row],[data-drop-zone]').forEach(element => {
    element.removeAttribute('data-rule-row');
    element.removeAttribute('data-drop-zone');
  });
  copy.removeAttribute('data-rule-row');
  copy.removeAttribute('data-moving');
  const ghost = document.createElement('div');
  ghost.inert = true;
  ghost.className = cn(overlaySurfaceStyle, 'pointer-events-none fixed z-100 rounded-xl px-3 py-2 opacity-90');
  // Out by the ghost's padding (px-3, py-2), so the copy sits exactly over the row.
  Object.assign(ghost.style, { left: `${rect.left - 12}px`, top: `${rect.top - 8}px`, width: `${rect.width + 24}px` });
  ghost.append(copy);
  document.body.append(ghost);
  return ghost;
}

function scrollContainer(element: Element) {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) return node;
  }
  return document.scrollingElement ?? document.documentElement;
}

/** Scrolls while the pointer is near the scroller's top or bottom, faster the closer it gets. */
function edgeScroll(scroller: Element, y: number) {
  const box =
    scroller === document.scrollingElement ? { top: 0, bottom: innerHeight } : scroller.getBoundingClientRect();
  const top = Math.max(box.top, 0) + SCROLL_EDGE;
  const bottom = Math.min(box.bottom, innerHeight) - SCROLL_EDGE;
  const overshoot = Math.max(-SCROLL_EDGE, Math.min(SCROLL_EDGE, Math.min(y - top, 0) + Math.max(y - bottom, 0)));
  if (overshoot !== 0) scroller.scrollBy(0, (overshoot / SCROLL_EDGE) * SCROLL_STEP);
}

/**
 * The zone the row lands in: the nearest line above or below the pointer among those whose width spans it, the
 * narrower (more deeply nested) one on a tie. None once the pointer leaves the builder.
 */
function nearestZone(move: Move, builder: Element) {
  const box = builder.getBoundingClientRect();
  const { x, y } = move.pointer;
  if (x < box.left || x > box.right || y < box.top - SCROLL_EDGE || y > box.bottom + SCROLL_EDGE) return undefined;
  let best: Move['over'];
  let bestDistance = Infinity;
  let bestWidth = Infinity;
  for (const zone of move.zones) {
    const rect = zone.getBoundingClientRect();
    if (x < rect.left || x > rect.right) continue;
    const distance = Math.abs(y - (rect.top + rect.height / 2));
    if (distance < bestDistance - 1 || (Math.abs(distance - bestDistance) <= 1 && rect.width < bestWidth)) {
      best = zone;
      bestDistance = distance;
      bestWidth = rect.width;
    }
  }
  return best;
}

function stopMove(move: Move) {
  if (move.frame !== undefined) cancelAnimationFrame(move.frame);
  if (move.onKeyDown) removeEventListener('keydown', move.onKeyDown, true);
  if (move.over) delete move.over.dataset.over;
  if (move.row) delete move.row.dataset.moving;
  move.ghost?.remove();
}

const parseZone = (element: HTMLElement): RuleDropZone | undefined => {
  const parts = element.dataset.dropZone?.split('.').map(Number);
  const index = parts?.pop();
  return parts && index !== undefined && parts.every(Number.isInteger) ? { group: parts, index } : undefined;
};

/**
 * Moves a row by its grip with pointer events, the way the dashboard editor moves widgets: the rows hold still, a
 * copy follows the pointer, and the line in the gap it will land in lights up. Drop zones carry
 * `data-drop-zone={dropZoneKey(zone)}`; only the zones the row can land in (not itself, not where it already is, not
 * past `maxDepth`) light. Escape cancels.
 */
export function useRuleMove({
  root,
  maxDepth,
  onDrop,
}: {
  root: RuleGroup | undefined;
  maxDepth: number;
  /** The rule after the drop, and where the dropped row landed. */
  onDrop: (next: { root: RuleGroup; path: RulePath }) => void;
}) {
  const active = React.useRef<Move | undefined>(undefined);
  // The click that ends a move would open the grip's menu.
  const swallowClick = React.useRef(false);

  React.useEffect(
    () => () => {
      if (active.current) stopMove(active.current);
    },
    [],
  );

  const finish = (move: Move) => {
    if (active.current !== move) return false;
    active.current = undefined;
    stopMove(move);
    return move.started;
  };

  const begin = (move: Move) => {
    const builder = move.handle.closest('[data-rule-builder]');
    move.row = move.handle.closest<HTMLElement>('[data-rule-row]') ?? undefined;
    if (!builder || !move.row || !root) return;
    move.started = true;
    move.dragged = JSON.stringify(getNode(root, move.path));
    move.zones = [...builder.querySelectorAll<HTMLElement>('[data-drop-zone]')].filter(element => {
      const zone = parseZone(element);
      return zone !== undefined && moveNode(root, move.path, zone.group, zone.index, maxDepth) !== undefined;
    });
    move.ghost = createGhost(move.row);
    move.row.dataset.moving = '';
    const scroller = scrollContainer(builder);
    const tick = () => {
      edgeScroll(scroller, move.pointer.y);
      if (move.ghost) move.ghost.style.top = `${move.pointer.y + GHOST_BELOW_POINTER}px`;
      const over = nearestZone(move, builder);
      if (over !== move.over) {
        if (move.over) delete move.over.dataset.over;
        if (over) over.dataset.over = '';
        move.over = over;
      }
      move.frame = requestAnimationFrame(tick);
    };
    move.frame = requestAnimationFrame(tick);
    // Capture, so Escape cancels the move without also closing the dialog around the builder.
    move.onKeyDown = event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      finish(move);
      if (move.handle.hasPointerCapture(move.pointerId)) move.handle.releasePointerCapture(move.pointerId);
    };
    addEventListener('keydown', move.onKeyDown, true);
  };

  const current = (event: React.PointerEvent<HTMLElement>) => {
    const move = active.current;
    return move && move.pointerId === event.pointerId ? move : undefined;
  };

  return {
    gripProps: (path: RulePath) => ({
      onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
        if (event.button !== 0 || !event.isPrimary || active.current) return;
        const point = { x: event.clientX, y: event.clientY };
        event.currentTarget.setPointerCapture(event.pointerId);
        swallowClick.current = false;
        active.current = {
          path,
          pointerId: event.pointerId,
          handle: event.currentTarget,
          origin: point,
          pointer: point,
          started: false,
          dragged: '',
          zones: [],
        };
      },
      onPointerMove: (event: React.PointerEvent<HTMLElement>) => {
        const move = current(event);
        if (!move) return;
        move.pointer = { x: event.clientX, y: event.clientY };
        const travelled = Math.hypot(move.pointer.x - move.origin.x, move.pointer.y - move.origin.y);
        if (!move.started && travelled >= MOVE_THRESHOLD) begin(move);
      },
      onPointerUp: (event: React.PointerEvent<HTMLElement>) => {
        const move = current(event);
        if (!move) return;
        const zone = move.over?.isConnected ? parseZone(move.over) : undefined;
        const landing = zone && dropResult(root, move.path, move.dragged, zone, maxDepth);
        if (finish(move)) {
          swallowClick.current = true;
          if (landing) onDrop(landing);
        }
      },
      onPointerCancel: (event: React.PointerEvent<HTMLElement>) => {
        const move = current(event);
        if (move) finish(move);
      },
      onLostPointerCapture: (event: React.PointerEvent<HTMLElement>) => {
        const move = current(event);
        if (move) finish(move);
      },
      style: GRIP_STYLE,
    }),
    /** True once for the click that ends a move, which shouldn't open the grip's menu. */
    consumeMoveClick: () => {
      const swallow = swallowClick.current;
      swallowClick.current = false;
      return swallow;
    },
  };
}
