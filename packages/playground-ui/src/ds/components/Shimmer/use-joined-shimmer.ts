import { useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';

/**
 * Lays one sweep over a line whose words shimmer in parts, each a `<Shimmer joined>` inside `line`: every part draws
 * its slice of a gradient as wide as the line, on the line's clock, so the words light as one piece of text. `words`
 * is the key of what the line says.
 */
export function useJoinedShimmer(line: RefObject<HTMLElement | null>, words: string) {
  const startTime = useRef<CSSNumberish | undefined>(undefined);

  useLayoutEffect(() => {
    const lineElement = line.current;
    const parts = () => lineElement?.querySelectorAll<HTMLElement>('.shimmer-joined') ?? [];
    if (!lineElement || parts().length === 0) return;

    const join = () => {
      const { left, width } = lineElement.getBoundingClientRect();
      lineElement.style.setProperty('--shimmer-line', `${width}px`);
      for (const part of parts()) {
        part.style.setProperty('--shimmer-at', `${part.getBoundingClientRect().left - left}px`);
        // A part that mounts later, such as the copy of the old words rolling out, starts its own cycle otherwise.
        for (const sweep of part.getAnimations?.() ?? []) {
          if (!(sweep instanceof CSSAnimation) || sweep.playState !== 'running') continue;
          if (startTime.current === undefined) startTime.current = sweep.startTime ?? undefined;
          else sweep.startTime = startTime.current;
        }
      }
    };

    join();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(join);
    observer.observe(lineElement);
    for (const part of parts()) observer.observe(part);
    return () => observer.disconnect();
  }, [line, words]);
}
