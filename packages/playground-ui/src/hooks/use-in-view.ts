import type { RefObject } from 'react';
import { useEffect, useState } from 'react';

export type UseInViewOptions = {
  /**
   * Scroll container to observe against. When omitted, the browser viewport is used.
   * Pass the list's own scroll viewport so the sentinel only fires when scrolled
   * into view inside that container.
   */
  root?: RefObject<HTMLElement | null>;
  /** Grows the root's box, in CSS margin syntax, so an element counts as in view before it shows. */
  rootMargin?: string;
};

/**
 * Tracks whether or not the given element is currently in view.
 * This is to replace framer-motion's `useInView` which has issues
 * tracking a ref that is set at a time other than mount.
 *
 * The observer is created in an effect (not in the callback ref) so that an
 * ancestor `root` ref, which React assigns after descendant refs, is already
 * populated when the observer is constructed.
 */
export const useInView = ({ root, rootMargin }: UseInViewOptions = {}) => {
  const [inView, setInView] = useState(false);
  const [node, setRef] = useState<HTMLElement | null>(null);

  useEffect(() => {
    if (!node) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry) return;
        setInView(entry.isIntersecting);
      },
      { root: root?.current ?? null, rootMargin },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, root, rootMargin]);

  return { inView, setRef };
};
