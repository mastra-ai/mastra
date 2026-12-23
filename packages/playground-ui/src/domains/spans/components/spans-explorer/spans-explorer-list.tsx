import type { ReactNode } from 'react';
import { spanListColumns } from '../../../traces/components/traces-list/trace-list-column-sets';
import { TracesListRoot } from '../../../traces/components/traces-list/traces-list-root';
import { useSpansExplorer } from './spans-explorer-context';
import { SPANS_LIST_ID } from './spans-explorer-list-id';

export type SpansExplorerListProps = {
  /**
   * The list's parts: `SpansExplorer.ListHeader`, `SpansExplorer.ListEmpty`, `SpansExplorer.ListRows`, then the
   * paging footer (`SpansExplorer.LoadMore` while the host has another page, `SpansExplorer.LoadingMore` while
   * it loads it).
   */
  children: ReactNode;
};

/** The listed spans, in the explorer's columns. Renders nothing until the host has spans. */
export function SpansExplorerList({ children }: SpansExplorerListProps) {
  const { rows, displayedColumns } = useSpansExplorer();
  if (!rows) return null;
  return (
    <TracesListRoot rows={rows} columns={spanListColumns(displayedColumns)} listId={SPANS_LIST_ID}>
      {children}
    </TracesListRoot>
  );
}
