import { ThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { useTraceSpans } from '@mastra/react/hooks/traces';

/** A turn's span tree; the messages next to it say why when its spans failed. */
export function TurnSpans({ traceId }: { traceId: string }) {
  const { data, isLoading } = useTraceSpans({ traceId, passive: true });
  if (isLoading) return <ThreadTrace.SpansSkeleton />;
  if (!data) return null;
  return <ThreadTrace.Spans spans={data.spans} />;
}
