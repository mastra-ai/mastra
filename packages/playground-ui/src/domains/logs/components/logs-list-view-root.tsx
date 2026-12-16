import { useVirtualizer } from '@tanstack/react-virtual';
import { useRef } from 'react';
import type { ReactNode } from 'react';
import type { LogRecord } from '../types';
import { LOGS_LIST_VIEW_COLUMNS } from './logs-list-view-columns';
import { useDataListKeyboard } from '@/ds/components/DataList';
import type { DataListSort } from '@/ds/components/DataList';
import { LogsDataList } from '@/ds/components/LogsDataList';

const ROW_HEIGHT = 36;
const OVERSCAN = 8;

export interface LogsListViewProps {
  /** The logs the host loaded. While it loads the first page, it renders `LogsListView.Skeleton` instead. */
  logs: LogRecord[];
  /** Under the rows: `LogsListView.NextPage`, after the DS `LoadingMore` the host flips while it loads the next page. */
  footer?: ReactNode;
  /** Stable per-render id for each log — used for React keys and for matching against `featuredLogId`.
   *  Build with `useLogsListNavigation`. */
  logIdMap: Map<LogRecord, string>;
  /** Currently featured/selected log — its row gets the highlighted background. */
  featuredLogId?: string | null;
  /** Called when a row is clicked. The current toggle + trace-sync logic is the consumer's call. */
  onLogClick: (log: LogRecord) => void;
  /** Current timestamp sort direction. When `onSortChange` is provided the Date/Time headers become sortable. */
  timestampSort?: DataListSort;
  onSortChange?: (direction: DataListSort, key: 'timestamp') => void;
}

/**
 * Virtualized presentational list. Renders only the visible window of logs via
 * TanStack Virtual, sandwiched between top/bottom Spacers that preserve total
 * scroll height. Owns no state and fetches no data.
 */
export function LogsListViewRoot({
  logs,
  footer,
  logIdMap,
  featuredLogId,
  onLogClick,
  timestampSort,
  onSortChange,
}: LogsListViewProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const virtualizer = useVirtualizer({
    count: logs.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: OVERSCAN,
  });

  const { getRowProps } = useDataListKeyboard({
    count: logs.length,
    containerRef: scrollRef,
    onNavigate: index => virtualizer.scrollToIndex(index),
    global: true,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();
  const paddingTop = virtualItems[0]?.start ?? 0;
  const paddingBottom =
    virtualItems.length > 0 ? Math.max(0, totalSize - (virtualItems[virtualItems.length - 1]?.end ?? 0)) : 0;

  return (
    <LogsDataList columns={LOGS_LIST_VIEW_COLUMNS} scrollRef={scrollRef} className="min-w-0" fit="container">
      <LogsDataList.Top>
        {onSortChange ? (
          <LogsDataList.SortableTopCell sortKey="timestamp" sort={timestampSort} onSortChange={onSortChange}>
            Date
          </LogsDataList.SortableTopCell>
        ) : (
          <LogsDataList.TopCell>Date</LogsDataList.TopCell>
        )}
        <LogsDataList.TopCell>Time</LogsDataList.TopCell>
        <LogsDataList.TopCell>Level</LogsDataList.TopCell>
        <LogsDataList.TopCell>Entity</LogsDataList.TopCell>
        <LogsDataList.TopCell>Message</LogsDataList.TopCell>
        <LogsDataList.TopCell>Data</LogsDataList.TopCell>
      </LogsDataList.Top>

      {logs.length === 0 ? (
        <LogsDataList.NoMatch message="No logs match your search" />
      ) : (
        <>
          <LogsDataList.Spacer height={paddingTop} />
          {virtualItems.map(vi => {
            const log = logs[vi.index];
            if (!log) return null;
            const id = logIdMap.get(log);
            // Defensive: consumer is expected to build `logIdMap` from the same `logs` list
            // (via `useLogsListNavigation`), but if they drift we'd rather drop the row than
            // ship a missing-key warning and broken selection highlighting.
            if (!id) return null;
            const isFeatured = id === featuredLogId;

            return (
              <LogsDataList.RowButton
                key={id}
                ref={virtualizer.measureElement}
                data-index={vi.index}
                {...getRowProps(vi.index)}
                onClick={() => onLogClick(log)}
                featured={isFeatured}
                variant={log.level === 'error' || log.level === 'fatal' ? 'error' : 'default'}
              >
                <LogsDataList.DateCell timestamp={log.timestamp} />
                <LogsDataList.TimeCell timestamp={log.timestamp} />
                <LogsDataList.LevelCell level={log.level} />
                <LogsDataList.EntityCell entityType={log.entityType} entityName={log.entityName} />
                <LogsDataList.MessageCell message={log.message} />
                <LogsDataList.DataCell data={log.data} />
              </LogsDataList.RowButton>
            );
          })}
          <LogsDataList.Spacer height={paddingBottom} />
        </>
      )}
      {footer}
    </LogsDataList>
  );
}
