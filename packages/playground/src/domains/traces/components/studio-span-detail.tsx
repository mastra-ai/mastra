import type { FeedbackOptions } from '@mastra/playground-ui/domains/traces/components/feedback-options';
import { TracePanel, useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useSpanFeedback } from '@mastra/react/hooks/traces';
import { useFullTraceSpans } from '../hooks/use-full-trace-spans';
import { useOpenSpanDetail } from '../hooks/use-open-span-detail';
import { LiveSpanInput, LiveSpanOutput } from './live-parts';
import { SpanFeedbackTab } from './span-feedback-tab';
import { StudioSpanDetailState } from './studio-span-detail-state';

export interface StudioSpanDetailProps {
  /** Shows the span's Feedback tab and loads its feedback. */
  withFeedback?: boolean;
  feedbackOptions?: FeedbackOptions;
}

/** The open span: its record, the tool registry and live tool cards in its tabs, and its feedback. */
export function StudioSpanDetail({ withFeedback = false, feedbackOptions }: StudioSpanDetailProps) {
  const { traceId, selectedSpanId } = useTracePanel();
  const isOpen = !!traceId && !!selectedSpanId;
  const detail = useOpenSpanDetail();
  const traceSpans = useFullTraceSpans();
  const { data: feedback } = useSpanFeedback({
    traceId,
    spanId: selectedSpanId,
    queryOptions: { enabled: withFeedback && isOpen },
  });

  return (
    <TracePanel.SpanDetail
      span={detail.data?.span}
      // Stands in for the tabs until the record lands: it reads the same request and picks its state.
      fallback={<StudioSpanDetailState />}
      traceSpans={traceSpans}
      // Each tab loads what it draws when it opens: the tool registry, the live tool cards.
      input={<LiveSpanInput />}
      output={<LiveSpanOutput />}
      feedbackTabBadge={withFeedback ? feedback?.pagination?.total : undefined}
      feedbackTabSlot={
        withFeedback
          ? ({ traceId: id, spanId }) => (
              <SpanFeedbackTab key={`${id}:${spanId}`} traceId={id} spanId={spanId} feedbackOptions={feedbackOptions} />
            )
          : undefined
      }
    />
  );
}
