import { useEffect, useEffectEvent, useState } from 'react';

export interface TracesListLoadMoreProps {
  /** Loads the next page. Called each time the end of the list scrolls into view while this part is shown. */
  onLoadMore: () => void;
}

/**
 * The end of the list, while the host has another page: it asks for the next page once it scrolls into
 * view. Render `TracesList.LoadingMore` in its place while that page loads.
 */
export function TracesListLoadMore({ onLoadMore }: TracesListLoadMoreProps) {
  const [sentinel, setSentinel] = useState<HTMLDivElement>();
  const loadMore = useEffectEvent(onLoadMore);

  useEffect(() => {
    if (!sentinel) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) loadMore();
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [sentinel]);

  // Zero-height so it adds no trailing space below the last row; the observer still fires for it at the edge.
  return <div ref={node => setSentinel(node ?? undefined)} aria-hidden className="col-span-full -mt-px" />;
}
