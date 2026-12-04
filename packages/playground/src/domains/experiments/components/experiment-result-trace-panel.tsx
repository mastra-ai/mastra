import type { ClientScoreRowData } from '@mastra/client-js';
import type { ExperimentResultDetailState } from '@mastra/playground-ui/domains/experiments';
import { OpenSpanFeedback } from '@/domains/traces/components/open-span-feedback';
import { OpenTraceFeedback } from '@/domains/traces/components/open-trace-feedback';
import { OpenTraceScores } from '@/domains/traces/components/open-trace-scores';
import { StudioTraceSide } from '@/domains/traces/components/studio-trace-side';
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

  return (
    <TraceSpanPanel
      size="wide"
      depth={2}
      traceId={featuredTraceId ?? undefined}
      selectedSpanId={featuredSpanId ?? null}
      onClose={() => {
        setFeaturedTraceId(null);
        setFeaturedSpanId(undefined);
      }}
      onSpanSelect={setFeaturedSpanId}
      traceHref={featuredTraceId ? `/traces?traceId=${encodeURIComponent(featuredTraceId)}` : undefined}
      side={
        <StudioTraceSide
          feedback={withFeedback && <OpenTraceFeedback />}
          scores={
            <OpenTraceScores
              onScoreSelect={scoreId => {
                // Only the experiment's own scores open in its score drawer.
                if (!scores?.some(score => score.id === scoreId)) return;
                setFeaturedTraceId(null);
                setFeaturedSpanId(undefined);
                setFeaturedScoreId(scoreId);
              }}
            />
          }
        />
      }
      spanFeedback={withFeedback && <OpenSpanFeedback />}
    />
  );
}
