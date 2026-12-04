import type { ReactNode } from 'react';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Button } from '@/ds/components/Button';
import { useInView } from '@/hooks/use-in-view';

interface LoadMoreSentinelProps {
  hasNextPage: boolean;
  /** Reads the next page; the sentinel shows it loading until the promise settles. */
  onLoadMore: () => Promise<unknown>;
  /** How many rows the list holds. A page that adds some loads the next one while the end stays in view. */
  loaded: number;
  /** Accessible label, e.g. "Load more issues". */
  label: string;
  /** A list-shaped placeholder for the page while it loads; without one, the button shows it loading. Pass null to hide it. */
  loadingIndicator?: ReactNode;
}

/**
 * Loads a page when it comes into view, and the next one each time a page adds rows while it stays
 * in view. A page that adds nothing, or fails, stops there and leaves the button to ask again.
 */
export function LoadMoreSentinel({ hasNextPage, onLoadMore, loaded, label, loadingIndicator }: LoadMoreSentinelProps) {
  const { inView, setRef } = useInView();
  const [reading, setReading] = useState(false);
  // Held in a ref as well: the end coming into view and a click can land in the same render.
  const readingRef = useRef(false);
  // The rows the list held when the last page was asked for while in view: in view, the next page waits for more.
  const askedAt = useRef<number | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadMore = () => {
    if (readingRef.current) return;
    readingRef.current = true;
    askedAt.current = loaded;
    setReading(true);
    onLoadMore()
      .catch(() => {})
      .finally(() => {
        readingRef.current = false;
        if (mounted.current) setReading(false);
      });
  };
  const loadMoreWhileInView = useEffectEvent(() => {
    if (!inView || !hasNextPage) {
      // Scrolled away and back, or showing another list once this one ended, the end asks again.
      askedAt.current = undefined;
      return;
    }
    if (askedAt.current !== loaded) loadMore();
  });

  // Runs again once a page settles: the rows it added may have landed while it was still being read.
  useEffect(() => {
    loadMoreWhileInView();
  }, [inView, loaded, reading, hasNextPage]);

  if (!hasNextPage) return null;

  return (
    <div ref={setRef} className="py-2">
      {reading && loadingIndicator !== undefined ? (
        loadingIndicator
      ) : (
        // Without a list-shaped placeholder, the button shows the page loading.
        <div className="flex justify-center">
          <Button variant="ghost" size="sm" onClick={loadMore} loading={reading}>
            {label}
          </Button>
        </div>
      )}
    </div>
  );
}
