import { TraceScoresListView } from '@mastra/playground-ui/domains/scores/components/trace-scores-list-view';
import { useState } from 'react';
import { useTraceScoresPage } from '../hooks/use-trace-scores-page';

export type TraceScoresProps = {
  traceId: string;
  /** Listed instead of the whole trace on servers older than the trace read. */
  rootSpanId?: string;
  onScoreSelect: (scoreId: string) => void;
};

/**
 * A trace's scores as a key/value list, whichever of its spans they were saved on, a page at a time. Mount it with a
 * `key` on the trace so a page index never leaks across traces.
 */
export function TraceScores({ traceId, rootSpanId, onScoreSelect }: TraceScoresProps) {
  const [page, setPage] = useState(0);
  const scores = useTraceScoresPage({ traceId, rootSpanId, page });

  if (scores.isLoading) return <TraceScoresListView.Skeleton />;
  // A failed request shows the empty list, as it always has.
  if (!scores.data) return <TraceScoresListView.Empty />;
  return <TraceScoresListView scores={scores.data} onScoreSelect={onScoreSelect} onPageChange={setPage} />;
}
