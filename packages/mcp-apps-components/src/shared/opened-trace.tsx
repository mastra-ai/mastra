import { DataPanel } from '@mastra/playground-ui/components/DataPanel';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { TracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import type { App } from '@modelcontextprotocol/ext-apps';
import { useState } from 'react';
import { describeTrace } from './describe-trace';
import { AppState, AskButton } from './host';
import { IN_CARD } from './in-card';
import { spansToShow } from './light-trace';
import type { LightTrace } from './light-trace';
import { SpanPanel } from './span-panel';
import { TraceTimelineHeading } from './trace-timeline-heading';
import { useMcpTraceRest } from './use-mcp-trace-rest';

export type OpenedTraceProps = {
  app: App;
  trace: LightTrace;
  /** Changes with each delivery of the trace, even an identical one, so its later pages load again. */
  deliveryId: number;
  spanId?: string;
};

/**
 * A trace's timeline, with the span the user picks open below it: a `TracePanel` in the app's card, its
 * spans loaded through `get_trace`. Render it with `key={trace.traceId}`: a span picked in one trace means
 * nothing in the next one.
 */
export function OpenedTrace({ app, trace, deliveryId, spanId }: OpenedTraceProps) {
  // The first page draws at once; the rest replaces it once every page has landed.
  const { data: rest, isPlaceholderData } = useMcpTraceRest(app, trace, deliveryId);
  const spans = spansToShow(trace, rest, isPlaceholderData);
  const [selectedSpanId, setSelectedSpanId] = useState(spanId);
  const selectedSpan = spans.find(span => span.spanId === selectedSpanId);
  const { context, prompt } = describeTrace({
    traceId: trace.traceId,
    spanCount: trace.spanCount,
    spans,
    selectedSpan,
  });
  const studioPath = `/traces?${new URLSearchParams({ traceId: trace.traceId, ...(selectedSpanId ? { spanId: selectedSpanId } : {}) })}`;
  const incomplete = rest?.incomplete && !isPlaceholderData;

  return (
    <AppState context={context} studioPath={studioPath}>
      <TracePanel
        traceId={trace.traceId}
        spans={spans}
        selectedSpanId={selectedSpanId ?? null}
        onSpanSelect={setSelectedSpanId}
        spanView="timeline"
        // The card has nothing to close: the app's own back link leaves the trace.
        onClose={() => {}}
      >
        {/* Scrolls inside a frame with a bounded height: fullscreen, or the explorer's fixed card. */}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <TracePanel.Frame
            variant="inline"
            className={IN_CARD}
            header={
              <TracePanel.Header
                title={<TraceTimelineHeading />}
                actions={
                  <AskButton label={selectedSpan ? 'Ask about this span' : 'Ask about this trace'} prompt={prompt} />
                }
              />
            }
            body={
              <>
                {incomplete && (
                  <Txt variant="body-sm" tone="muted" className="px-4 py-2" role="alert">
                    Showing the first {spans.length} of {trace.spanCount} spans; couldn't load the rest.
                  </Txt>
                )}
                <DataPanel.Content className="p-0">
                  <TracePanel.Spans />
                </DataPanel.Content>
              </>
            }
          />
          {selectedSpanId && (
            <div className="border-surface-rim h-[32rem] border-t">
              <SpanPanel app={app} traceId={trace.traceId} spanId={selectedSpanId} deliveryId={deliveryId} />
            </div>
          )}
        </div>
      </TracePanel>
    </AppState>
  );
}
