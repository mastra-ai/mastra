import type { PointerEvent as ReactPointerEvent } from 'react';

import { morphComposerLine } from './composer-line-motion';

const pressOwners = new WeakMap<Event, Element>();

/** React bubbles portaled pickers through the composer, so this sees presses the DOM tree does not. */
export function claimComposerPress(event: ReactPointerEvent<HTMLFormElement>) {
  pressOwners.set(event.nativeEvent, event.currentTarget);
}

/** Fired on the input when its value changes without an `input` event, such as a controlled reset after Send. */
export const COMPOSER_FIT_EVENT = 'composer:fit';

const setFlag = (root: HTMLElement, name: string, on: boolean) =>
  on ? root.setAttribute(name, 'true') : root.removeAttribute(name);

/**
 * Whether the input's text, or its placeholder while empty, overflows its slot on the one line. Lays the
 * line out to measure it, so it reads the line as it would be drawn, details and all; the caller restores
 * or replaces the state in the same task, before anything paints.
 */
function overflowsLine(root: HTMLElement, engaged: boolean) {
  const input = root.querySelector<HTMLTextAreaElement>('[data-slot="composer-input"]');
  if (!input) return false;
  if (input.value.includes('\n')) return true;
  setFlag(root, 'data-engaged', engaged);
  root.removeAttribute('data-open');
  return input.scrollWidth > input.clientWidth;
}

/**
 * Tracks focus as `data-engaged`, which shows what the idle line hides, and opens the composer with
 * `data-open` only once the text no longer fits on the line. Settles pointer presses on click, not
 * blur: a layout shift mid-press would swallow the click.
 */
export function attachComposerEngagement(root: HTMLFormElement | null) {
  if (!root) return;

  let glides: Animation[] = [];
  let press: Event | undefined;
  let pointerDown = false;

  const engaged = () => root.hasAttribute('data-engaged');
  const open = () => root.hasAttribute('data-open');
  const gliding = () => glides.some(animation => animation.playState === 'running');

  const settle = (nextEngaged: boolean) => {
    // A running glide holds widths that skew the measure, so then only the morph, which cancels it first, measures.
    if (!gliding()) {
      const was = { engaged: engaged(), open: open() };
      const nextOpen = overflowsLine(root, nextEngaged);
      setFlag(root, 'data-engaged', was.engaged);
      setFlag(root, 'data-open', was.open);
      if (was.engaged === nextEngaged && was.open === nextOpen) return;
    }
    glides = morphComposerLine(
      root,
      () => {
        const nextOpen = overflowsLine(root, nextEngaged);
        setFlag(root, 'data-engaged', nextEngaged);
        setFlag(root, 'data-open', nextOpen);
      },
      glides,
    );
    // Text typed or a size changed mid-glide was left for now; measure again once it lands.
    const landed = glides;
    if (landed.length > 0) {
      Promise.all(landed.map(animation => animation.finished)).then(
        () => glides === landed && refit(),
        () => {},
      );
    }
  };
  const engage = (next: boolean) => settle(next);
  const refit = () => {
    if (!gliding()) settle(engaged());
  };

  const onFocusIn = (event: FocusEvent) => {
    if (event.target instanceof HTMLElement && event.target.dataset.slot === 'composer-input') engage(true);
  };
  const onFocusOut = (event: FocusEvent) => {
    const next = event.relatedTarget;
    if (pointerDown || (next instanceof Node && root.contains(next))) return;
    if (root.querySelector('[aria-expanded="true"]')) return;
    engage(false);
  };
  const onInput = (event: Event) => {
    if (event.target instanceof HTMLElement && event.target.dataset.slot === 'composer-input') refit();
  };
  // Document capture runs before React's root listener claims the press.
  const onPointerDown = (event: PointerEvent) => {
    pointerDown = true;
    press = engaged() ? event : undefined;
  };
  const onPointerUp = () => {
    pointerDown = false;
  };
  const onClick = () => {
    if (press && pressOwners.get(press) !== root) engage(false);
    press = undefined;
  };

  // A restored draft or a long placeholder starts open, without a glide.
  setFlag(root, 'data-open', overflowsLine(root, engaged()));

  // Width only: the box's own height glide would otherwise feed back into another measure.
  let width = root.clientWidth;
  const resizes =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          const next = root.clientWidth;
          if (next === width) return;
          width = next;
          refit();
        })
      : undefined;
  resizes?.observe(root);

  // A trailing action's label can arrive or change after the last measure, such as the model's name once it loads.
  const actionsEnd = root.querySelector('[data-slot="composer-actions-end"]');
  const actionChanges = new MutationObserver(refit);
  if (actionsEnd) actionChanges.observe(actionsEnd, { childList: true, characterData: true, subtree: true });

  root.addEventListener('focusin', onFocusIn);
  root.addEventListener('focusout', onFocusOut);
  root.addEventListener('input', onInput);
  root.addEventListener(COMPOSER_FIT_EVENT, onInput);
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('pointerup', onPointerUp, true);
  document.addEventListener('pointercancel', onPointerUp, true);
  document.addEventListener('click', onClick, true);

  return () => {
    resizes?.disconnect();
    actionChanges.disconnect();
    root.removeEventListener('focusin', onFocusIn);
    root.removeEventListener('focusout', onFocusOut);
    root.removeEventListener('input', onInput);
    root.removeEventListener(COMPOSER_FIT_EVENT, onInput);
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('pointerup', onPointerUp, true);
    document.removeEventListener('pointercancel', onPointerUp, true);
    document.removeEventListener('click', onClick, true);
    for (const animation of glides) animation.cancel();
  };
}
