import { useLayoutEffect, useRef } from 'react';

const WIDTH_ANIMATION = { duration: 300, easing: 'ease-in-out' } as const;

/**
 * Animates an element's width each time `layoutKey` changes (a drawer's size or depth). Unlike a CSS
 * width transition, the element takes its new width at once and only its box animates, from the width it
 * was last painted at: its content lays out at the final width from the first frame, and can measure it in
 * its own layout effects (they run before this one), e.g. to keep a column steady while the box grows.
 */
export function useWidthAnimation(element: HTMLElement | null, layoutKey: string) {
  const paintedWidth = useRef<number | undefined>(undefined);
  const animation = useRef<Animation | undefined>(undefined);

  // Resize observations are delivered after layout, so between two frames this holds the painted width,
  // mid-animation too.
  useLayoutEffect(() => {
    if (!element || !('ResizeObserver' in globalThis)) return;
    const observer = new ResizeObserver(([entry]) => {
      paintedWidth.current = entry?.borderBoxSize[0]?.inlineSize;
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      paintedWidth.current = undefined;
    };
  }, [element]);

  useLayoutEffect(() => {
    const from = paintedWidth.current;
    if (!element || from === undefined || typeof element.animate !== 'function') return;
    // A resize that is still running would otherwise be measured instead of the new width.
    animation.current?.cancel();
    // Fractional and untransformed (a stacked drawer is scaled down), like the observed width.
    const to = parseFloat(getComputedStyle(element).width);
    const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (Math.abs(to - from) < 0.5 || reduceMotion) return;
    animation.current = element.animate([{ width: `${from}px` }, { width: `${to}px` }], WIDTH_ANIMATION);
  }, [element, layoutKey]);
}
