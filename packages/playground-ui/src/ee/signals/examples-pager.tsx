import { TablePagination } from '@/ds/components/Table/table-pagination';

export const EXAMPLES_PAGE_SIZE = 5;

/** The standard pager over a detail panel's examples, which page by offset; the page count derives from the trace count. */
export function ExamplesPager({
  traceCount,
  offset,
  onOffsetChange,
}: {
  traceCount: number;
  offset: number;
  onOffsetChange: (offset: number) => void;
}) {
  const pageCount = Math.ceil(traceCount / EXAMPLES_PAGE_SIZE);
  if (pageCount <= 1 && offset === 0) return null;

  return (
    <TablePagination
      aria-label="Example pages"
      numbers={false}
      align="start"
      className="mt-3"
      page={Math.floor(offset / EXAMPLES_PAGE_SIZE)}
      pageCount={pageCount}
      onPageChange={page => onOffsetChange(page * EXAMPLES_PAGE_SIZE)}
    />
  );
}
