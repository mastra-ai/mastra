import {
  TraceScoresListView,
  TraceScoresListViewSkeleton,
} from '@mastra/playground-ui/domains/scores/components/trace-scores-list-view';
import { useTraceSpanScores } from '@mastra/react/hooks/scores';
import { useState } from 'react';

export type RootSpanScoresProps = {
  traceId: string;
  spanId: string;
  onScoreSelect: (scoreId: string) => void;
};

/**
 * A trace's root span scores as a key/value list, a page at a time. Mount it with a `key` on the trace/span pair so
 * a page index never leaks across traces.
 */
export function RootSpanScores({ traceId, spanId, onScoreSelect }: RootSpanScoresProps) {
  const [page, setPage] = useState(0);
  const scores = useTraceSpanScores({ traceId, spanId, page, queryOptions: { enabled: !!traceId && !!spanId } });

  if (scores.isLoading) return <TraceScoresListViewSkeleton />;
  // A failed request shows the empty list, as it always has.
  if (!scores.data) return <TraceScoresListView.Empty />;
  return <TraceScoresListView scores={scores.data} onScoreSelect={onScoreSelect} onPageChange={setPage} />;
}
