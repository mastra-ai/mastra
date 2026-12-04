import { DataListLoadingRows } from './data-list-skeleton';

export type DataListNextPageLoadingProps = {
  isLoading?: boolean;
  hasMore?: boolean;
  setEndOfListElement?: (element: HTMLDivElement | null) => void;
  /** Announced while the next page loads. */
  loadingText?: string;
};

/** The infinite-scroll sentinel; while the next page loads it shows the same skeleton rows as the first load. */
export function DataListNextPageLoading({
  isLoading,
  setEndOfListElement,
  loadingText = 'Loading more',
}: DataListNextPageLoadingProps) {
  if (!setEndOfListElement) {
    return null;
  }

  return (
    <>
      {isLoading && <DataListLoadingRows label={loadingText} rows={3} />}
      {/* Zero-height, so it adds no trailing space below the last row; IntersectionObserver still fires for a
          zero-area target at the viewport edge. */}
      <div ref={setEndOfListElement} className="col-span-full -mt-px" />
    </>
  );
}
