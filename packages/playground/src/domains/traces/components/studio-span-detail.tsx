import { SpanDataPanel } from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import { TracePanel, useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useSpanFeedback } from '@mastra/react/hooks/traces';
import type { ReactNode } from 'react';
import { useOpenSpanDetail } from '../hooks/use-open-span-detail';
import { LiveSpanInput, LiveSpanOutput } from './live-parts';
import { StudioSpanDetailState } from './studio-span-detail-state';

export interface StudioSpanDetailProps {
  /** The span's Feedback view, e.g. `OpenSpanFeedback`; no Feedback tab without it. Its count loads with it. */
  feedback?: ReactNode;
}

/** The open span: its record, the tool registry and live tool cards in its tabs, and the feedback the host hands it. */
export function StudioSpanDetail({ feedback }: StudioSpanDetailProps) {
  const { traceId, selectedSpanId } = useTracePanel();
  const isOpen = !!traceId && !!selectedSpanId;
  const detail = useOpenSpanDetail();
  const feedbackPage = useSpanFeedback({
    traceId,
    spanId: selectedSpanId,
    queryOptions: { enabled: !!feedback && isOpen },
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
      {feedback && (
        <SpanDataPanel.Tab value="feedback" count={feedbackPage.data?.pagination?.total}>
          {feedback}
        </SpanDataPanel.Tab>
      )}
    </TracePanel.SpanDetail>
  );
}
