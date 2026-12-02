import type { FeedbackOptions } from '@mastra/playground-ui/domains/traces/components/feedback-options';
import { SpanDataPanel } from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import { TracePanel, useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useSpanFeedback } from '@mastra/react/hooks/traces';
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
  const { data: feedback } = useSpanFeedback({
    traceId,
    spanId: selectedSpanId,
    queryOptions: { enabled: withFeedback && isOpen },
  });

  return (
    // Until the record lands, its state stands in for the tabs: it reads the same request and picks its state.
    <TracePanel.SpanDetail span={detail.data?.span} fallback={<StudioSpanDetailState />}>
      <SpanDataPanel.Tab value="details">
        <SpanDataPanel.Details />
      </SpanDataPanel.Tab>
      {/* Each tab loads what it draws when it opens: the tool registry, the trace's spans, the live tool cards. */}
      <SpanDataPanel.Tab value="input">
        <LiveSpanInput />
      </SpanDataPanel.Tab>
      <SpanDataPanel.Tab value="output">
        <LiveSpanOutput />
      </SpanDataPanel.Tab>
      {withFeedback && selectedSpanId && (
        <SpanDataPanel.Tab value="feedback" count={feedback?.pagination?.total}>
          <SpanFeedbackTab
            key={`${traceId}:${selectedSpanId}`}
            traceId={traceId}
            spanId={selectedSpanId}
            feedbackOptions={feedbackOptions}
          />
        </SpanDataPanel.Tab>
      )}
    </TracePanel.SpanDetail>
  );
}
