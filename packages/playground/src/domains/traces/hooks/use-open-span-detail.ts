import { useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useSpanDetail } from '@mastra/react/hooks/traces';

/** The record of the span open in the trace panel (`getSpan`), through the Mastra client. */
export function useOpenSpanDetail() {
  const { traceId, selectedSpanId } = useTracePanel();
  return useSpanDetail({ traceId, spanId: selectedSpanId, queryOptions: { enabled: !!traceId && !!selectedSpanId } });
}
