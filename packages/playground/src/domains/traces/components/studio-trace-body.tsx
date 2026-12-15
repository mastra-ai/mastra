import { TracePanel, useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { getTraceThreadId } from '@mastra/playground-ui/domains/traces/components/trace-thread-context';
import type { ReactNode } from 'react';
import { StudioSpanDetail } from './studio-span-detail';

export interface StudioTraceBodyProps {
  /** The span tree or timeline, holding its skeleton until the trace lands. */
  spans: ReactNode;
  /** The Messages tab, e.g. `StudioTraceMessages`; offered only when the trace is an agent turn on a thread. */
  messages?: ReactNode;
  /** The open span's Feedback view, e.g. `OpenSpanFeedback`; the span offers no Feedback tab without it. */
  spanFeedback?: ReactNode;
}

/** The open trace's body as Studio lays it out in every trace drawer: the spans (or messages), and the open span. */
export function StudioTraceBody({ spans, messages, spanFeedback }: StudioTraceBodyProps) {
  const { rootSpan, anchorSpanId } = useTracePanel();
  const isThreadTurn = !!getTraceThreadId(rootSpan, anchorSpanId);
  return (
    <TracePanel.Body
      main={
        <TracePanel.Main
          search={<TracePanel.Search />}
          notices={<TracePanel.RootError />}
          spans={spans}
          messages={isThreadTurn ? messages : undefined}
        />
      }
      span={<StudioSpanDetail feedback={spanFeedback} />}
    />
  );
}
