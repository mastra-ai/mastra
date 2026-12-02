import type { ReactNode } from 'react';
import { TracesListRows } from '../../../traces/components/traces-list/traces-list-rows';
import type { TracesListErrorRow, TracesListViewTrace } from '../../../traces/components/traces-list/traces-list-types';
import { useSpansExplorer } from './spans-explorer-context';

export type SpansExplorerListRowsProps = {
  /** The full error of a failed row, in its hover card (e.g. a host part that loads the span). */
  errorDetails?: (row: TracesListErrorRow) => ReactNode;
};

/** The listed spans, with the open one featured: clicking it closes it, any other row opens. */
export function SpansExplorerListRows({ errorDetails }: SpansExplorerListRowsProps) {
  const { selection, onSelectionChange } = useSpansExplorer();
  const toggleSpan = (row: TracesListViewTrace) => {
    if (!row.spanId) return;
    const isOpen = selection?.traceId === row.traceId && selection.spanId === row.spanId;
    onSelectionChange(isOpen ? undefined : { traceId: row.traceId, spanId: row.spanId });
  };
  return (
    <TracesListRows
      isFeatured={row => row.traceId === selection?.traceId && row.spanId === selection.spanId}
      onRowClick={toggleSpan}
      errorDetails={errorDetails}
    />
  );
}
