import {
  TraceScoresTabView,
  TraceScoresTabViewSkeleton,
} from '@mastra/playground-ui/domains/scores/components/trace-scores-tab-view';
import { useTraceSpanScores } from '@mastra/react/hooks/scores';
import { useState } from 'react';

export type TurnScoresProps = {
  traceId: string;
  spanId: string;
  onScoreSelect: (scoreId: string) => void;
};

/**
 * A thread turn's Scores view: its root span scores as cards, a page at a time. Mount it with a `key` on the turn's
 * trace so a page index never leaks across turns.
 */
export function TurnScores({ traceId, spanId, onScoreSelect }: TurnScoresProps) {
  const [page, setPage] = useState(0);
  const scores = useTraceSpanScores({ traceId, spanId, page, queryOptions: { enabled: !!traceId && !!spanId } });

  if (scores.isLoading) return <TraceScoresTabViewSkeleton />;
  // A failed request shows the empty state, as it always has.
  if (!scores.data) return <TraceScoresTabView.Empty />;
  return <TraceScoresTabView scores={scores.data} onScoreSelect={onScoreSelect} onPageChange={setPage} />;
}
