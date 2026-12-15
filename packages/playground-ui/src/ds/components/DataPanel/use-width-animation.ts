import { useLayoutEffect, useRef } from 'react';

const SLIDE = { duration: 300, easing: 'ease-in-out' } as const;

/**
 * Animates a right-anchored drawer to its new width each time `layoutKey` changes (its size, depth or
 * width). The drawer and its content take the new width at once, so nothing lays out again while it moves:
 * only `translate` animates, from where its left edge was painted. Growing, the new room comes in from the
 * edge of the screen; shrinking, the drawer slides back to it.
 */
export function useWidthAnimation(element: HTMLElement | null, layoutKey: string) {
  const laidOutWidth = useRef<number | undefined>(undefined);
  const slide = useRef<Animation | undefined>(undefined);

  // Resize observations are delivered after layout, so between two frames this holds the width the
  // drawer was last laid out at.
  useLayoutEffect(() => {
    if (!element || !('ResizeObserver' in globalThis)) return;
    const observer = new ResizeObserver(([entry]) => {
      laidOutWidth.current = entry?.borderBoxSize[0]?.inlineSize;
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      laidOutWidth.current = undefined;
    };
  }, [element]);

  useLayoutEffect(() => {
    const from = laidOutWidth.current;
    if (!element || from === undefined || typeof element.animate !== 'function') return;
    // A slide cut short by the next one: that one starts from where the drawer got to.
    const sliding = slide.current?.playState === 'running';
    const offset = sliding ? parseFloat(getComputedStyle(element).translate) || 0 : 0;
    slide.current?.cancel();
    // Untransformed, like the observed width: a drawer stacked under another is scaled down.
    const to = parseFloat(getComputedStyle(element).width);
    const start = to - from + offset;
    if (Math.abs(start) < 0.5 || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    slide.current = element.animate([{ translate: `${start}px 0` }, { translate: '0 0' }], SLIDE);
  }, [element, layoutKey]);
}
