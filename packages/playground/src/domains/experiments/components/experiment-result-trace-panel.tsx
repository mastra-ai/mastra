import type { ClientScoreRowData } from '@mastra/client-js';
import type { ExperimentResultDetailState } from '@mastra/playground-ui/domains/experiments';
import { useExperimentTrace } from '@mastra/react/hooks/experiments';
import { TraceSpanPanel } from '@/domains/traces/components/trace-span-panel';

export interface ExperimentResultTracePanelProps {
  state: ExperimentResultDetailState;
  scores?: ClientScoreRowData[];
  /** Shows the Feedback tabs and fetches their feedback. */
  withFeedback: boolean;
}

/** Trace of an experiment result, for `ExperimentResultDetail`'s `tracePanel` slot. */
export function ExperimentResultTracePanel({ state, scores, withFeedback }: ExperimentResultTracePanelProps) {
  const { featuredTraceId, setFeaturedTraceId, featuredSpanId, setFeaturedSpanId, setFeaturedScoreId } = state;

  const { data: traceData, isLoading: isTraceLoading } = useExperimentTrace({
    traceId: featuredTraceId,
    queryOptions: { enabled: !!featuredTraceId },
  });
  const traceSpans = traceData?.spans;
  const anchorSpan = traceSpans?.find(span => !span.parentSpanId);

  return (
    <TraceSpanPanel
      size="wide"
      depth={2}
      traceId={featuredTraceId ?? undefined}
      spans={traceSpans}
      isLoadingSpans={isTraceLoading}
      selectedSpanId={featuredSpanId ?? null}
      onClose={() => {
        setFeaturedTraceId(null);
        setFeaturedSpanId(undefined);
      }}
      onSpanSelect={setFeaturedSpanId}
      traceHref={featuredTraceId ? `/traces?traceId=${encodeURIComponent(featuredTraceId)}` : undefined}
      anchorSpanId={anchorSpan?.spanId}
      withFeedback={withFeedback}
      onScoreSelect={(_traceId, scoreId) => {
        // Only the experiment's own scores open in its score drawer.
        if (!scores?.some(score => score.id === scoreId)) return;
        setFeaturedTraceId(null);
        setFeaturedSpanId(undefined);
        setFeaturedScoreId(scoreId);
      }}
    />
  );
}
