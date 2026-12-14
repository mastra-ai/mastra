import { TraceScoresTabView } from '@mastra/playground-ui/domains/scores/components/trace-scores-tab-view';
import { useTraceScores } from '@mastra/react/hooks/scores';
import { useState } from 'react';

/** Scores open in Studio, which this app can't route to. */
const ignoreScore = () => {};

/**
 * A turn's Scores view: the turn's scores as cards, whichever of its spans they were saved on, a page at a time.
 * Mount it with a `key` on the turn's trace so a page index never leaks across turns.
 */
export function TurnScores({ traceId }: { traceId: string }) {
  const [page, setPage] = useState(0);
  const scores = useTraceScores({ traceId, page, queryOptions: { enabled: !!traceId } });

  if (scores.isLoading) return <TraceScoresTabView.Skeleton />;
  // A failed request shows the empty state, as it always has.
  if (!scores.data) return <TraceScoresTabView.Empty />;
  return <TraceScoresTabView scores={scores.data} onScoreSelect={ignoreScore} onPageChange={setPage} />;
}
