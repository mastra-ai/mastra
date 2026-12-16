export type DataListNextPageLoadingProps = {
  hasMore?: boolean;
  setEndOfListElement?: (element: HTMLDivElement | null) => void;
};

/** The end of the list, observed so the host can load the next page. Render `LoadingMore` above it for the loading state. */
export function DataListNextPageLoading({ setEndOfListElement }: DataListNextPageLoadingProps) {
  if (!setEndOfListElement) {
    return null;
  }

  return (
    // Zero-height so it adds no trailing space below the last row;
    // IntersectionObserver still fires for a zero-area target at the viewport edge.
    <div ref={setEndOfListElement} className="col-span-full -mt-px" />
  );
}
