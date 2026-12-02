import { ThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { useTraceSpans } from '@mastra/react/hooks/traces';

/** A turn's span tree, from the turn's spans the thread already loads; the messages say why when they failed. */
export function ThreadTurnSpans({ traceId }: { traceId: string }) {
  const { data, isLoading } = useTraceSpans({ traceId, passive: true });
  if (isLoading) return <ThreadTrace.SpansSkeleton />;
  if (!data) return null;
  return <ThreadTrace.Spans spans={data.spans} />;
}
