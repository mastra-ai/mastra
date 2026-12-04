import type { ReactNode } from 'react';
import { TracesListRows } from '../traces-list/traces-list-rows';
import type { TracesListErrorRow, TracesListViewTrace } from '../traces-list/traces-list-types';
import { useTracesSelection } from './traces-explorer-context';
import type { TracesExplorerUsage } from './traces-explorer-data';

export type TracesExplorerListRowsProps = {
  /** Token and estimated-cost totals by trace id, for the usage columns (`useTraceUsage(…).data` from `@mastra/react/hooks/traces`). */
  usage?: TracesExplorerUsage;
  /** The full error of a failed row, in its hover card (e.g. a host part that loads the span). */
  errorDetails?: (row: TracesListErrorRow) => ReactNode;
};

/** The listed traces, with the open one featured: clicking it closes it, any other row opens. */
export function TracesExplorerListRows({ usage, errorDetails }: TracesExplorerListRowsProps) {
  const { selectedTraceId, selectTrace, closeTrace } = useTracesSelection();
  const toggleTrace = (row: TracesListViewTrace) => {
    if (row.traceId === selectedTraceId) closeTrace();
    else selectTrace(row.traceId);
  };
  return (
    <TracesListRows
      isFeatured={row => row.traceId === selectedTraceId}
      onRowClick={toggleTrace}
      usage={usage}
      errorDetails={errorDetails}
    />
  );
}
