import { Fragment } from 'react';
import type { ReactNode } from 'react';
import type { TraceUsageSummary } from '../../trace-list-columns';
import { useTracesListContext } from './traces-list-context';
import { TracesListRowsContext } from './traces-list-rows-context';
import type { TracesListErrorRow, TracesListViewTrace } from './traces-list-types';
import { TracesDataList } from '@/ds/components/DataList';

export type TracesListRowsProps = {
  /** Called when a row is clicked. Toggling the open row is the host's call. */
  onRowClick: (row: TracesListViewTrace) => void;
  /** Whether a row is the open one, highlighted. */
  isFeatured?: (row: TracesListViewTrace) => boolean;
  /** Token and estimated-cost totals by trace id, for the usage columns. */
  usage?: ReadonlyMap<string, TraceUsageSummary>;
  /**
   * The full error of a failed row, in the hover card of its output cell, mounted only while the card is
   * open (e.g. a host part that loads the span and renders `TraceErrorDetails`). Defaults to the stored preview.
   */
  errorDetails?: (row: TracesListErrorRow) => ReactNode;
};

/** The rows, virtualized against the list's scroll area. Renders nothing while the list is empty. */
export function TracesListRows({ onRowClick, isFeatured, usage, errorDetails }: TracesListRowsProps) {
  const { rows, columns, virtualizer, getRowProps } = useTracesListContext();
  if (rows.length === 0) return null;

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();
  const paddingTop = virtualItems[0]?.start ?? 0;
  const lastItemEnd = virtualItems.at(-1)?.end ?? totalSize;
  const paddingBottom = Math.max(0, totalSize - lastItemEnd);

  return (
    <TracesListRowsContext.Provider value={{ usage, errorDetails }}>
      <TracesDataList.Spacer height={paddingTop} />
      {virtualItems.map(item => {
        const row = rows[item.index];
        if (!row) return undefined;
        return (
          <TracesDataList.RowButton
            key={`${row.traceId}:${row.spanId ?? ''}`}
            ref={virtualizer.measureElement}
            data-index={item.index}
            {...getRowProps(item.index)}
            onClick={() => onRowClick(row)}
            featured={isFeatured?.(row) ?? false}
          >
            {columns.map(column => (
              <Fragment key={column.key}>{column.cell(row)}</Fragment>
            ))}
          </TracesDataList.RowButton>
        );
      })}
      <TracesDataList.Spacer height={paddingBottom} />
    </TracesListRowsContext.Provider>
  );
}
