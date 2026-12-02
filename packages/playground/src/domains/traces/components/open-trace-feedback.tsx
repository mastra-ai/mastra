import type { FeedbackOptions } from '@mastra/playground-ui/domains/traces/components/feedback-options';
import { useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { TraceFeedbackTab } from './trace-feedback-tab';

/** The open trace's feedback, for `StudioTraceSide`'s `feedback` view. */
export function OpenTraceFeedback({ feedbackOptions }: { feedbackOptions?: FeedbackOptions }) {
  const { traceId } = useTracePanel();
  // Keyed by trace, so a draft or a page never carries into the next trace.
  return <TraceFeedbackTab key={traceId} traceId={traceId} feedbackOptions={feedbackOptions} />;
}
