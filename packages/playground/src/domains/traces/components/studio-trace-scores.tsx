import { TracePanel, useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useTraceScoresPage } from '../hooks/use-trace-scores-page';
import { OpenTraceScores } from './open-trace-scores';

/**
 * "Scores" with its count, opening the trace's scores and "Score trace". Picking a score closes the popover,
 * unless `onScoreSelect` returns `false` because the host did not open it.
 */
export function StudioTraceScores({ onScoreSelect }: { onScoreSelect: (scoreId: string) => boolean | void }) {
  const { traceId, rootSpan, setScoresOpen } = useTracePanel();
  // The list asks for the same first page, so one request serves both.
  const scoresPage = useTraceScoresPage({ traceId, rootSpanId: rootSpan?.spanId });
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
