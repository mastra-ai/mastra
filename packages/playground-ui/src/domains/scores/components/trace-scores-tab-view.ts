import { TraceScoresTabViewEmpty } from './trace-scores-tab-view-empty';
import { TraceScoresTabViewRoot } from './trace-scores-tab-view-root';
import { TraceScoresTabViewSkeleton } from './trace-scores-tab-view-skeleton';

/**
 * Scores for the trace's anchor span, one card per scoring. It never fetches: the host loads a page of the span's
 * scores (`useTraceSpanScores`), owns the page index, and picks the part.
 *
 * @example
 * if (scores.isLoading) return <TraceScoresTabView.Skeleton />;
 * if (!scores.data) return <TraceScoresTabView.Empty />;
 * return <TraceScoresTabView scores={scores.data} onScoreSelect={openScore} onPageChange={setPage} />;
 */
export const TraceScoresTabView = Object.assign(TraceScoresTabViewRoot, {
  Skeleton: TraceScoresTabViewSkeleton,
  Empty: TraceScoresTabViewEmpty,
});

export type { TraceScoresTabViewProps } from './trace-scores-tab-view-root';
export { TraceScoresTabViewSkeleton };
