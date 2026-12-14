import { TracePanel, useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useTraceSpanScores } from '@mastra/react/hooks/scores';
import { OpenTraceScores } from './open-trace-scores';

/**
 * "Scores" with its count, opening the root span's scores and "Score trace". Picking a score closes the popover,
 * unless `onScoreSelect` returns `false` because the host did not open it.
 */
export function StudioTraceScores({ onScoreSelect }: { onScoreSelect: (scoreId: string) => boolean | void }) {
  const { traceId, rootSpan, setScoresOpen } = useTracePanel();
  const rootSpanId = rootSpan?.spanId;
  // The list asks for its first page with `page: 0`: the same key, so one request serves both.
  const scoresPage = useTraceSpanScores({
    traceId,
    spanId: rootSpanId,
    page: 0,
    queryOptions: { enabled: !!traceId && !!rootSpanId },
  });
  return (
    <TracePanel.Scores count={scoresPage.data?.pagination?.total} action={<TracePanel.ScoreButton />}>
      <OpenTraceScores
        onScoreSelect={scoreId => {
          if (onScoreSelect(scoreId) !== false) setScoresOpen(false);
        }}
      />
    </TracePanel.Scores>
  );
}
