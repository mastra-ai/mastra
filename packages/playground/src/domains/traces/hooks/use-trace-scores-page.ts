import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useTraceScores, useTraceSpanScores } from '@mastra/react/hooks/scores';

/**
 * A page of a trace's scores, whichever of its spans they were saved on. A server without the `traceScores`
 * capability predates the trace read, so there it is the root span's scores, as Studio listed before.
 */
export function useTraceScoresPage({
  traceId,
  rootSpanId,
  page = 0,
}: {
  traceId: string;
  rootSpanId?: string;
  page?: number;
}) {
  // A failed capabilities request is not asked again here: that would reset it to loading under the traces page.
  const capabilities = useObservabilityCapabilities({ queryOptions: { retryOnMount: false } });
  const byTrace = capabilities.data?.capabilities.traceScores ?? false;
  const known = !capabilities.isLoading;
  const traceScores = useTraceScores({ traceId, page, queryOptions: { enabled: known && byTrace && !!traceId } });
  const rootSpanScores = useTraceSpanScores({
    traceId,
    spanId: rootSpanId,
    page,
    queryOptions: { enabled: known && !byTrace && !!traceId && !!rootSpanId },
  });
  const scores = byTrace ? traceScores : rootSpanScores;
  return { data: scores.data, isLoading: capabilities.isLoading || scores.isLoading };
}
