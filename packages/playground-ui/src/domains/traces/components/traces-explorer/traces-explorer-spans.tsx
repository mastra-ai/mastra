import type { TraceSpanRecord } from '../../types';
import { TracePanel } from '../trace-panel';
import { useTracesList, useTracesSelection } from './traces-explorer-context';

export type TracesExplorerSpansProps = {
  /** Every span of the open trace with its payload (`trace.fullTrace.spans`): rows a signal started are labelled with it. */
  traceSpans?: TraceSpanRecord[];
};

/**
 * The open trace's span tree and timeline as the explorer draws them: the spans the selection highlights
 * are featured, and the listed row's time to first chunk and token are marked on the timeline. Pass it as
 * `TracesExplorer.Panel`'s `spans`; a host with another span view passes its own element instead.
 */
export function TracesExplorerSpans({ traceSpans }: TracesExplorerSpansProps) {
  const { rows } = useTracesList();
  const { selection } = useTracesSelection();
  const listedRow = rows?.find(row => row.traceId === selection.traceId);

  return (
    <TracePanel.Spans
      featuredSpanIds={selection.highlightSpanIds}
      streamingTimings={listedRow}
      traceSpans={traceSpans}
    />
  );
}
