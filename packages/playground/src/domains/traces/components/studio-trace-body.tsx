import { TracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import type { ReactNode } from 'react';
import { StudioSpanDetail } from './studio-span-detail';

export interface StudioTraceBodyProps {
  /** The column next to the spans, typically a `StudioTraceSide`; none without it. */
  side?: ReactNode;
  /** The span tree or timeline, holding its skeleton until the trace lands. */
  spans: ReactNode;
  /** The open span's Feedback view, e.g. `OpenSpanFeedback`; the span offers no Feedback tab without it. */
  spanFeedback?: ReactNode;
}

/** The open trace's body as Studio lays it out in every trace drawer: side column, spans, and the open span. */
export function StudioTraceBody({ side, spans, spanFeedback }: StudioTraceBodyProps) {
  return (
    <TracePanel.Body
      side={side}
      main={
        <TracePanel.Main
          toolbar={<TracePanel.SpansToolbar search={<TracePanel.Search />} actions={<TracePanel.SpanViewSwitch />} />}
          notices={<TracePanel.RootError />}
          spans={spans}
        />
      }
      span={<StudioSpanDetail feedback={spanFeedback} />}
    />
  );
}
