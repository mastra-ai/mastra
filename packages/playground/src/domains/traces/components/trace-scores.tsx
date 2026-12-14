import { TraceScoresListView } from '@mastra/playground-ui/domains/scores/components/trace-scores-list-view';
import { useTraceScores } from '@mastra/react/hooks/scores';
import { useState } from 'react';

export type TraceScoresProps = {
  traceId: string;
  onScoreSelect: (scoreId: string) => void;
};

/**
 * A trace's scores as a key/value list, whichever of its spans they were saved on, a page at a time. Mount it with a
 * `key` on the trace so a page index never leaks across traces.
 */
export function TraceScores({ traceId, onScoreSelect }: TraceScoresProps) {
  const [page, setPage] = useState(0);
  const scores = useTraceScores({ traceId, page, queryOptions: { enabled: !!traceId } });

  if (scores.isLoading) return <TraceScoresListView.Skeleton />;
  // A failed request shows the empty list, as it always has.
  if (!scores.data) return <TraceScoresListView.Empty />;
  return <TraceScoresListView scores={scores.data} onScoreSelect={onScoreSelect} onPageChange={setPage} />;
}
