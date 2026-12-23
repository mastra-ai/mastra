import { TracePanel, useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useTraceFeedback } from '@mastra/react/hooks/traces';
import type { ReactNode } from 'react';

/** "Feedback" with its count, opening the trace's feedback thread handed in `children`, e.g. `OpenTraceFeedback`. */
export function StudioTraceFeedback({ children }: { children: ReactNode }) {
  const { traceId } = useTracePanel();
  // The thread re-uses this first-page query through React Query's cache.
  const feedbackPage = useTraceFeedback({ traceId, queryOptions: { enabled: !!traceId } });
  return <TracePanel.Feedback count={feedbackPage.data?.pagination?.total}>{children}</TracePanel.Feedback>;
}
