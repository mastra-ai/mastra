import { useVirtualizer } from '@tanstack/react-virtual';
import { useRef } from 'react';
import type { ReactNode } from 'react';
import type { TracesListColumn } from './traces-list-column';
import { TracesListContext } from './traces-list-context';
import type { TracesListViewTrace } from './traces-list-types';
import { TracesDataList, useDataListKeyboard } from '@/ds/components/DataList';

const ROW_HEIGHT = 36;
const OVERSCAN = 8;

export type TracesListProps = {
  /** The rows the host loaded. While it loads the first page, it renders `TracesList.Skeleton` instead. */
  rows: TracesListViewTrace[];
  /**
   * The columns, in order: `traceListColumns(preferences)`, `spanListColumns` or `threadListColumns`, with any
   * column of the host's own inserted or replaced.
   */
  columns: TracesListColumn[];
  /** Storage id for the persisted column order. Use a distinct id per page so each keeps its own order. */
  listId: string;
  /** The list's parts, in order: `TracesList.Header`, `TracesList.Empty`, `TracesList.Rows`, then a paging footer. */
  children: ReactNode;
};

/** A virtualized list of traces, spans or threads: the rows and the columns its parts draw. */
export function TracesListRoot({ rows, columns, listId, children }: TracesListProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: OVERSCAN,
  });
  const { getRowProps } = useDataListKeyboard({
    count: rows.length,
    containerRef: scrollRef,
    onNavigate: index => virtualizer.scrollToIndex(index),
    global: true,
  });
  return (
    <TracesListContext.Provider value={{ rows, columns, scrollRef, virtualizer, getRowProps }}>
      <TracesDataList
        reorderable
        id={listId}
        columns={columns.map(column => column.width).join(' ')}
        columnKeys={columns.map(column => column.key)}
        fit="container"
        scrollRef={scrollRef}
        className="min-w-0"
      >
        {children}
      </TracesDataList>
    </TracesListContext.Provider>
  );
}
