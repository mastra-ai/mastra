import { LoadingMore } from '@/ds/components/LoadingMore';

export type DataListNextPageLoadingProps = {
  isLoading?: boolean;
  hasMore?: boolean;
  setEndOfListElement?: (element: HTMLDivElement | null) => void;
  /** Announced to assistive tech while the next page loads, e.g. `Loading more logs`. */
  label?: string;
};

export function DataListNextPageLoading({ isLoading, setEndOfListElement, label }: DataListNextPageLoadingProps) {
  if (!setEndOfListElement) {
    return null;
  }

  return (
    // Zero-height when idle so it adds no trailing space below the last row;
    // IntersectionObserver still fires for a zero-area target at the viewport edge.
    <div ref={setEndOfListElement} className="col-span-full -mt-px">
      <LoadingMore loading={Boolean(isLoading)} label={label} />
    </div>
  );
}
