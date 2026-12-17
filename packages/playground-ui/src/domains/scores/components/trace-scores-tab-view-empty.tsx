import { EmptyState } from '@/ds/components/EmptyState';

/** `TraceScoresTabView` for a span with no scores, or when the host has none to show. */
export function TraceScoresTabViewEmpty() {
  return <EmptyState titleSlot="No scores yet" descriptionSlot="Score this trace to see results here." />;
}
