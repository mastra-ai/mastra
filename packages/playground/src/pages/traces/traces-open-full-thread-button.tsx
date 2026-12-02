import { useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { getTraceThreadId } from '@mastra/playground-ui/domains/traces/components/trace-thread-context';
import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useThreadHasOtherTraces } from '@mastra/react/hooks/traces';

/** "Open full thread", offered only when the trace's thread holds other turns than this one. */
export function TracesOpenFullThreadButton() {
  const { rootSpan, anchorSpanId } = useTracePanel();
  const threadId = getTraceThreadId(rootSpan, anchorSpanId);
  const threadHasOtherTraces = useThreadHasOtherTraces({ threadId, queryOptions: { enabled: !!threadId } });
  if (!threadHasOtherTraces) return null;
  return <TracesExplorer.OpenFullThreadButton />;
}
