import { useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useTraceSpans } from '@mastra/react/hooks/traces';

/**
 * The open trace's spans with their payloads. Passive: the full trace is shared by the Messages column, the
 * signal labels and the tool results, and the trace list drives its refreshes.
 */
export function useFullTrace() {
  const { traceId } = useTracePanel();
  return useTraceSpans({ traceId, passive: true, queryOptions: { enabled: !!traceId } });
}

/** The full trace's spans, for the parts that only enrich their view with them (signal labels, tool results). */
export function useFullTraceSpans() {
  return useFullTrace().data?.spans;
}
