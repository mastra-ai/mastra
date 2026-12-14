import { TracePanel, useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useTraceScores } from '@mastra/react/hooks/scores';
import { OpenTraceScores } from './open-trace-scores';

/**
 * "Scores" with its count, opening the trace's scores and "Score trace". Picking a score closes the popover,
 * unless `onScoreSelect` returns `false` because the host did not open it.
 */
export function StudioTraceScores({ onScoreSelect }: { onScoreSelect: (scoreId: string) => boolean | void }) {
  const { traceId, setScoresOpen } = useTracePanel();
  // The list asks for its first page with `page: 0`: the same key, so one request serves both.
  const scoresPage = useTraceScores({ traceId, page: 0, queryOptions: { enabled: !!traceId } });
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
