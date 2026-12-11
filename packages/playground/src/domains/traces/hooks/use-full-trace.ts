import { useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useTraceSpans } from '@mastra/react/hooks/traces';

/**
 * The open trace's spans with their payloads, through the Mastra client. Passive: the panel's slots share
 * the query the panel's host opened (`useTraceOrBranchSpans`, `useTraceSpans`), which drives its refreshes.
 */
export function useFullTrace() {
  const { traceId } = useTracePanel();
  return useTraceSpans({ traceId, passive: true, queryOptions: { enabled: !!traceId } });
}
