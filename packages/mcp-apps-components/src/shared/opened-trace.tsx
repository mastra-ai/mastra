import { DataPanel } from '@mastra/playground-ui/components/DataPanel';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { formatHierarchicalSpans } from '@mastra/playground-ui/domains/traces/components/format-hierarchical-spans';
import { TraceSpanTimeline } from '@mastra/playground-ui/domains/traces/components/trace-span-timeline';
import { TraceSummaryDescription } from '@mastra/playground-ui/domains/traces/components/trace-summary-description';
import type { App } from '@modelcontextprotocol/ext-apps';
import { useMemo, useState } from 'react';
import { describeTrace } from './describe-trace';
import { AppState, AskButton } from './host';
import { IN_CARD } from './in-card';
import { spansToShow } from './light-trace';
import type { LightTrace } from './light-trace';
import { SpanPanel } from './span-panel';
import { useExpandedSpanIds } from './use-expanded-span-ids';
import { useMcpTraceRest } from './use-mcp-trace-rest';

export type OpenedTraceProps = {
  app: App;
  trace: LightTrace;
  /** Changes with each delivery of the trace, even an identical one, so its later pages load again. */
  deliveryId: number;
  spanId?: string;
};

/**
 * A trace's timeline, with the span the user picks open below it. Render it with `key={trace.traceId}`:
 * a span picked in one trace means nothing in the next one.
 */
export function OpenedTrace({ app, trace, deliveryId, spanId }: OpenedTraceProps) {
  // The first page draws at once; the rest replaces it once every page has landed.
  const { data: rest, isPlaceholderData } = useMcpTraceRest(app, trace, deliveryId);
  const spans = spansToShow(trace, rest, isPlaceholderData);
  const [selectedSpanId, setSelectedSpanId] = useState(spanId);
  const hierarchicalSpans = useMemo(() => formatHierarchicalSpans(spans), [spans]);
  const { expandedSpanIds, setExpandedSpanIds } = useExpandedSpanIds(spans.map(span => span.spanId));
  const rootSpan = spans.find(span => span.parentSpanId == null);
  const selectedSpan = spans.find(span => span.spanId === selectedSpanId);
  const { context, prompt } = describeTrace({
    traceId: trace.traceId,
    spanCount: trace.spanCount,
    spans,
    selectedSpan,
  });
  const studioPath = `/traces?${new URLSearchParams({ traceId: trace.traceId, ...(selectedSpanId ? { spanId: selectedSpanId } : {}) })}`;

  return (
    <AppState context={context} studioPath={studioPath}>
      {/* Scrolls inside a frame with a bounded height: fullscreen, or the explorer's fixed card. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <DataPanel variant="inline" title={`Trace ${trace.traceId}`} className={IN_CARD}>
          <DataPanel.Header>
            <DataPanel.HeaderContent>
              <DataPanel.Heading>Trace Timeline</DataPanel.Heading>
              {rootSpan && <TraceSummaryDescription rootSpan={rootSpan} />}
            </DataPanel.HeaderContent>
            <AskButton label={selectedSpan ? 'Ask about this span' : 'Ask about this trace'} prompt={prompt} />
          </DataPanel.Header>
          {rest?.incomplete && !isPlaceholderData && (
            <Txt variant="body-sm" tone="muted" className="px-4 py-2" role="alert">
              Showing the first {spans.length} of {trace.spanCount} spans; couldn't load the rest.
            </Txt>
          )}
          <DataPanel.Content className="p-0">
            <TraceSpanTimeline
              hierarchicalSpans={hierarchicalSpans}
              selectedSpanId={selectedSpanId}
              onSpanClick={id => setSelectedSpanId(current => (current === id ? undefined : id))}
              expandedSpanIds={expandedSpanIds}
              setExpandedSpanIds={setExpandedSpanIds}
            />
          </DataPanel.Content>
        </DataPanel>
        {selectedSpanId && (
          <div className="border-surface-rim h-[32rem] border-t">
            <SpanPanel
              app={app}
              traceId={trace.traceId}
              spanId={selectedSpanId}
              deliveryId={deliveryId}
              onClose={() => setSelectedSpanId(undefined)}
            />
          </div>
        )}
      </div>
    </AppState>
  );
}
