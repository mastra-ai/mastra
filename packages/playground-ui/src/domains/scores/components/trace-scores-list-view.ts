import { TraceScoresListViewEmpty } from './trace-scores-list-view-empty';
import { TraceScoresListViewRoot } from './trace-scores-list-view-root';
import { TraceScoresListViewSkeleton } from './trace-scores-list-view-skeleton';

/**
 * Scores for the trace's anchor span as a key/value list: one line per scoring, the scorer opening the score and
 * its value on the right. It never fetches: the host loads a page of the span's scores (`useTraceSpanScores`), owns
 * the page index, and picks the part.
 *
 * @example
 * if (scores.isLoading) return <TraceScoresListView.Skeleton />;
 * if (!scores.data) return <TraceScoresListView.Empty />;
 * return <TraceScoresListView scores={scores.data} onScoreSelect={openScore} onPageChange={setPage} />;
 */
export const TraceScoresListView = Object.assign(TraceScoresListViewRoot, {
  Skeleton: TraceScoresListViewSkeleton,
  Empty: TraceScoresListViewEmpty,
});

export type { TraceScoresListViewProps } from './trace-scores-list-view-root';
export { TraceScoresListViewSkeleton };
