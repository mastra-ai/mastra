import { Txt } from '@/ds/components/Txt';

/** `TraceScoresListView` for a span with no scores, or when the host has none to show. */
export function TraceScoresListViewEmpty() {
  return (
    <Txt variant="caption" tone="muted">
      No scores yet. Score this trace to see results here.
    </Txt>
  );
}
