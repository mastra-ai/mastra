import type { FeedbackOptions } from '@mastra/playground-ui/domains/traces/components/feedback-options';
import { useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { SpanFeedbackTab } from './span-feedback-tab';

/** The open span's feedback, for `StudioTraceBody`'s `spanFeedback` view. */
export function OpenSpanFeedback({ feedbackOptions }: { feedbackOptions?: FeedbackOptions }) {
  const { traceId, selectedSpanId } = useTracePanel();
  if (!selectedSpanId) return null;
  // Keyed by span, so a draft or a page never carries into another span.
  return (
    <SpanFeedbackTab
      key={`${traceId}:${selectedSpanId}`}
      traceId={traceId}
      spanId={selectedSpanId}
      feedbackOptions={feedbackOptions}
    />
  );
}
