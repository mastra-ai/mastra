import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent } from 'react';

/** How far the pointer travels before a press on a grip becomes a move, so a click doesn't start one. */
const MOVE_THRESHOLD = 4;
/** Within this distance of the list's top or bottom the pointer scrolls it, up to `SCROLL_STEP` px a frame. */
const SCROLL_EDGE = 48;
const SCROLL_STEP = 16;

/** Where a moved link lands: a group, and the index it takes there. */
export type CustomizeLinkTarget = { group: string; index: number };

type Point = { x: number; y: number };

type Move = {
  id: string;
  pointerId: number;
  grip: HTMLElement;
  origin: Point;
  pointer: Point;
  started: boolean;
  ghost?: HTMLElement;
  target?: CustomizeLinkTarget;
  frame?: number;
  cancelOnEscape?: (event: KeyboardEvent) => void;
};

/** A copy of the row that follows the pointer; the row itself stays in place, dimmed. */
function createGhost(grip: HTMLElement) {
  const row = grip.closest<HTMLElement>('[data-customize-row]');
  const ghost = row?.cloneNode(true);
  if (!row || !(ghost instanceof HTMLElement)) return undefined;
  const rect = row.getBoundingClientRect();
  ghost.removeAttribute('data-customize-row');
  ghost.inert = true;
  ghost.classList.add('pointer-events-none', 'fixed', 'z-50', 'rounded-lg', 'bg-card', 'px-3.5', 'shadow-raised');
  Object.assign(ghost.style, {
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
  });
  // A dialog is a transformed ancestor, so the copy lives on the body to stay under the pointer.
  document.body.append(ghost);
  return ghost;
}

function scrollContainer(element: Element) {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) return node;
  }
  return undefined;
}

function edgeScroll(scroller: Element | undefined, y: number) {
  if (!scroller) return;
  const box = scroller.getBoundingClientRect();
  const overshoot = Math.max(
    -SCROLL_EDGE,
    Math.min(SCROLL_EDGE, Math.min(y - (box.top + SCROLL_EDGE), 0) + Math.max(y - (box.bottom - SCROLL_EDGE), 0)),
  );
  if (overshoot !== 0) scroller.scrollBy(0, (overshoot / SCROLL_EDGE) * SCROLL_STEP);
}

/** The gap under the pointer: before the row it's over if it's in that row's top half, else after it. */
function targetAt(move: Move): CustomizeLinkTarget | undefined {
  const root = move.grip.closest('[data-customize-groups]');
  const hit = document.elementFromPoint(move.pointer.x, move.pointer.y);
  if (!hit || !root?.contains(hit)) return undefined;
  const row = hit.closest<HTMLElement>('[data-customize-row]');
  const group = hit.closest<HTMLElement>('[data-customize-group]')?.dataset.customizeGroup;
  if (!group) return undefined;
  if (!row) {
    // Over the group but not a row: its heading drops at the top, anywhere else at the end.
    const count = Number(hit.closest<HTMLElement>('[data-customize-group]')?.dataset.linkCount ?? 0);
    return { group, index: hit.closest('[data-customize-group-heading]') ? 0 : count };
  }
  const rect = row.getBoundingClientRect();
  const index = Number(row.dataset.index);
  return { group, index: move.pointer.y < rect.top + rect.height / 2 ? index : index + 1 };
}

/** Removes what a move added to the page; the hook's state is the caller's to clear. */
function stopMove(move: Move) {
  if (move.frame !== undefined) cancelAnimationFrame(move.frame);
  if (move.cancelOnEscape) removeEventListener('keydown', move.cancelOnEscape, true);
  move.ghost?.remove();
  if (move.grip.hasPointerCapture(move.pointerId)) move.grip.releasePointerCapture(move.pointerId);
}

const sameTarget = (a?: CustomizeLinkTarget, b?: CustomizeLinkTarget) => a?.group === b?.group && a?.index === b?.index;

/** Spread on a row's grip. */
export type CustomizeLinkGripProps = {
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLElement>) => void;
  onPointerCancel: () => void;
  /** Keeps a touch on the grip from scrolling the list instead of moving the row. */
  style: CSSProperties;
};

/**
 * Moves a link with pointer events, as the dashboards move widgets: a copy follows the pointer, the row stays in
 * place dimmed, and `target` says where the line shows and the link lands. Escape cancels.
 */
export function useCustomizeLinkMove({ onDrop }: { onDrop: (id: string, target: CustomizeLinkTarget) => void }) {
  const active = useRef<Move>(undefined);
  const [moving, setMoving] = useState<{ id: string; target?: CustomizeLinkTarget }>();

  const finish = (move: Move) => {
    if (active.current !== move) return;
    active.current = undefined;
    stopMove(move);
    setMoving(undefined);
  };

  // A dialog closing mid-move takes the copy and listeners with it.
  useEffect(
    () => () => {
      if (active.current) stopMove(active.current);
    },
    [],
  );

  const begin = (move: Move) => {
    move.started = true;
    move.ghost = createGhost(move.grip);
    const scroller = scrollContainer(move.grip);
    const tick = () => {
      edgeScroll(scroller, move.pointer.y);
      if (move.ghost) {
        move.ghost.style.translate = `${move.pointer.x - move.origin.x}px ${move.pointer.y - move.origin.y}px`;
      }
      const target = targetAt(move);
      if (!sameTarget(target, move.target)) {
        move.target = target;
        setMoving({ id: move.id, target });
      }
      move.frame = requestAnimationFrame(tick);
    };
    move.frame = requestAnimationFrame(tick);
    move.cancelOnEscape = event => {
      if (event.key !== 'Escape') return;
      // The dialog would close on this Escape too; here it only cancels the move.
      event.preventDefault();
      event.stopPropagation();
      finish(move);
    };
    addEventListener('keydown', move.cancelOnEscape, true);
    setMoving({ id: move.id });
  };

  const gripProps = (id: string): CustomizeLinkGripProps => ({
    onPointerDown: event => {
      if (event.button !== 0 || !event.isPrimary || active.current) return;
      const point = { x: event.clientX, y: event.clientY };
      event.currentTarget.setPointerCapture(event.pointerId);
      active.current = {
        id,
        pointerId: event.pointerId,
        grip: event.currentTarget,
        origin: point,
        pointer: point,
        started: false,
      };
    },
    onPointerMove: event => {
      const move = active.current;
      if (!move || move.pointerId !== event.pointerId) return;
      move.pointer = { x: event.clientX, y: event.clientY };
      if (
        !move.started &&
        Math.hypot(move.pointer.x - move.origin.x, move.pointer.y - move.origin.y) >= MOVE_THRESHOLD
      ) {
        begin(move);
      }
    },
    onPointerUp: event => {
      const move = active.current;
      if (!move || move.pointerId !== event.pointerId) return;
      move.pointer = { x: event.clientX, y: event.clientY };
      const target = move.started ? targetAt(move) : undefined;
      finish(move);
      if (target) onDrop(move.id, target);
    },
    onPointerCancel: () => {
      if (active.current) finish(active.current);
    },
    style: { touchAction: 'none' },
  });

  return { gripProps, moving };
}
