import { ExperimentResultPanel, useExperimentResultPanel } from '@mastra/playground-ui/domains/experiments';
import { useTraceFeedback } from '@mastra/react/hooks/traces';
import type { ReactNode } from 'react';
import { TraceFeedbackTab } from '@/domains/traces/components/trace-feedback-tab';

/** Details and Feedback tabs for the open result. It counts the feedback on the result's trace for the tab. */
function FeedbackTabs({ children }: { children: ReactNode }) {
  const { result } = useExperimentResultPanel();
  const traceId = result.traceId ?? undefined;
  // Fetched as soon as the panel opens so the tab can flag feedback still needing review.
  const { data } = useTraceFeedback({ traceId, queryOptions: { enabled: Boolean(traceId) } });
  return (
    <ExperimentResultPanel.FeedbackTabs
      feedback={id => <TraceFeedbackTab key={id} traceId={id} />}
      feedbackCount={data?.pagination?.total ?? undefined}
    >
      {children}
    </ExperimentResultPanel.FeedbackTabs>
  );
}

export interface StudioResultFeedbackTabsProps {
  /** Shows the Feedback tab and fetches its feedback; servers without the trace-query API have none. */
  withFeedback: boolean;
  /** The details tab: `ExperimentResultPanel.Content`. */
  children: ReactNode;
}

/** The open result's body, split into Details and Feedback when the server serves feedback. */
export function StudioResultFeedbackTabs({ withFeedback, children }: StudioResultFeedbackTabsProps) {
  if (!withFeedback) return children;
  return <FeedbackTabs>{children}</FeedbackTabs>;
}
