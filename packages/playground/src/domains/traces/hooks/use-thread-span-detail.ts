import { useThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { useSpanDetail } from '@mastra/react/hooks/traces';

/** The record of the span open in the thread view (`getSpan`), through the Mastra client. */
export function useThreadSpanDetail() {
  const { selected } = useThreadTrace();
  return useSpanDetail({
    traceId: selected?.traceId,
    spanId: selected?.spanId,
    queryOptions: { enabled: !!selected },
  });
}
