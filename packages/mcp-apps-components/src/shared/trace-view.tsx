import { DataPanel } from '@mastra/playground-ui/components/DataPanel';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { formatHierarchicalSpans } from '@mastra/playground-ui/domains/traces/components/format-hierarchical-spans';
import {
  SpanDataPanelError,
  SpanDataPanelNotFound,
  SpanDataPanelSkeleton,
} from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import { SpanDataPanelView } from '@mastra/playground-ui/domains/traces/components/span-data-panel-view';
import {
  TracePanelSpansError,
  TracePanelSpansSkeleton,
} from '@mastra/playground-ui/domains/traces/components/trace-panel/trace-panel-main';
import { TraceSpanTimeline } from '@mastra/playground-ui/domains/traces/components/trace-span-timeline';
import { TraceSummaryDescription } from '@mastra/playground-ui/domains/traces/components/trace-summary-description';
import type { LightSpanRecord } from '@mastra/playground-ui/domains/traces/types';
import { useSpanDetail, useTraceLightSpans } from '@mastra/react/hooks/traces';
import { useMemo, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { AppState, AskButton } from './host';

/** The built-in server's light trace (`get_trace`): every span's tree fields, paged by `nextOffset`. */
export type LightTrace = { traceId: string; spanCount: number; spans: LightSpanRecord[]; nextOffset?: number };

export function isLightTrace(value: unknown): value is LightTrace {
  return !!value && typeof value === 'object' && Array.isArray((value as LightTrace).spans);
}

/** How many spans the trace has in all: `get_trace`'s count, which the app's fetch keeps on Studio's light trace. */
function spanCountOf(trace: { spans: LightSpanRecord[] }): number {
  return 'spanCount' in trace && typeof trace.spanCount === 'number' ? trace.spanCount : trace.spans.length;
}

/** The app's card already frames the trace, so its panels drop their own edge and rounding inside it. */
const IN_CARD = 'shadow-none [--studio-frame-radius:0px]';

function SpanPanel({ traceId, spanId, onClose }: { traceId: string; spanId: string; onClose: () => void }) {
  const { data } = useSpanDetail({ traceId, spanId });
  return (
    <DataPanel variant="inline" title={`Span ${spanId}`} className={IN_CARD}>
      {/* Until the record lands, its state stands in for the tabs; it reads the same request. */}
      <SpanDataPanelView
        traceId={traceId}
        spanId={spanId}
        span={data?.span}
        fallback={<SpanPanelState traceId={traceId} spanId={spanId} />}
        onClose={onClose}
      />
    </DataPanel>
  );
}

/** Where the span's tabs go before its record lands: loading, failed, or not found. */
function SpanPanelState({ traceId, spanId }: { traceId: string; spanId: string }) {
  const { isLoading, error } = useSpanDetail({ traceId, spanId });
  if (isLoading) return <SpanDataPanelSkeleton />;
  if (error) return <SpanDataPanelError error={error} />;
  return <SpanDataPanelNotFound />;
}

function errorMessage(span: LightSpanRecord): string | undefined {
  const { error } = span as { error?: unknown };
  if (error == null) return undefined;
  const message = typeof error === 'object' && 'message' in error ? error.message : error;
  return typeof message === 'string' ? message.slice(0, 300) : 'unknown error';
}

/** A span as one line: its type and name, whether it failed, and how long it took. */
function describeSpan(span: LightSpanRecord): string {
  const ms = span.endedAt ? Date.parse(String(span.endedAt)) - Date.parse(String(span.startedAt)) : undefined;
  const error = errorMessage(span);
  return [
    `${span.spanType} "${span.name}" (span ${span.spanId})`,
    error ? `failed: ${error}` : span.endedAt ? 'succeeded' : 'still running',
    ms !== undefined && !Number.isNaN(ms) ? `took ${ms}ms` : undefined,
  ]
    .filter(Boolean)
    .join(', ');
}

/** What the model hears about the open trace, and what "Ask" asks it. */
function traceState(traceId: string, spans: LightSpanRecord[], selected: LightSpanRecord | undefined) {
  const root = spans.find(span => span.parentSpanId == null);
  const failed = spans.filter(span => errorMessage(span));
  const context = [
    `They're viewing trace ${traceId}${root ? `, whose root is ${describeSpan(root)}` : ''}. It has ${spans.length} spans${failed.length ? `, ${failed.length} of them failed` : ''}.`,
    selected && `The span open beside it is ${describeSpan(selected)}.`,
  ]
    .filter(Boolean)
    .join(' ');
  const prompt = selected
    ? `Look into the ${describeSpan(selected)} in trace ${traceId}. What did it do${errorMessage(selected) ? ', and why did it fail' : ''}?`
    : `Look into trace ${traceId}. Summarize what happened${failed.length ? ' and why it failed' : ''}.`;
  return { context, prompt };
}

/**
 * The trace's timeline, with the picked span's details below it. `spanCount` is how many spans the trace has
 * in all, once its pages are read: more than `spans` when some couldn't be loaded.
 */
function OpenedTrace({
  traceId,
  spans,
  spanCount,
  spanId,
}: {
  traceId: string;
  spans: LightSpanRecord[];
  spanCount?: number;
  spanId?: string;
}) {
  const [selectedSpanId, setSelectedSpanId] = useState(spanId);
  const hierarchicalSpans = useMemo(() => formatHierarchicalSpans(spans), [spans]);
  // Every span starts expanded, spans from later pages too; the timeline's collapses are what's kept.
  const [collapsedSpanIds, setCollapsedSpanIds] = useState<string[]>([]);
  const spanIds = spans.map(span => span.spanId);
  const expandedSpanIds = spanIds.filter(id => !collapsedSpanIds.includes(id));
  const setExpandedSpanIds: Dispatch<SetStateAction<string[]>> = next =>
    setCollapsedSpanIds(collapsed => {
      const expanded = typeof next === 'function' ? next(spanIds.filter(id => !collapsed.includes(id))) : next;
      return spanIds.filter(id => !expanded.includes(id));
    });
  const rootSpan = spans.find(span => span.parentSpanId == null);
  const selectedSpan = spans.find(span => span.spanId === selectedSpanId);
  const { context, prompt } = traceState(traceId, spans, selectedSpan);
  const studioPath = `/traces?${new URLSearchParams({ traceId, ...(selectedSpanId ? { spanId: selectedSpanId } : {}) })}`;

  return (
    <AppState context={context} studioPath={studioPath}>
      {/* Scrolls inside a frame with a bounded height: fullscreen, or the explorer's fixed card. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <DataPanel variant="inline" title={`Trace ${traceId}`} className={IN_CARD}>
          <DataPanel.Header>
            <DataPanel.HeaderContent>
              <DataPanel.Heading>Trace Timeline</DataPanel.Heading>
              {rootSpan && <TraceSummaryDescription rootSpan={rootSpan} />}
            </DataPanel.HeaderContent>
            <AskButton label={selectedSpan ? 'Ask about this span' : 'Ask about this trace'} prompt={prompt} />
          </DataPanel.Header>
          {spanCount !== undefined && spans.length < spanCount && (
            <Txt variant="body-sm" tone="muted" className="px-4 py-2" role="alert">
              Showing the first {spans.length} of {spanCount} spans; couldn't load the rest.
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
            <SpanPanel traceId={traceId} spanId={selectedSpanId} onClose={() => setSelectedSpanId(undefined)} />
          </div>
        )}
      </div>
    </AppState>
  );
}

/**
 * Loads a trace through `get_trace`, page by page, and draws it with `spanId` open when given. `firstPage` is
 * a `get_trace` result the host already handed the app: it shows while the rest of the trace loads.
 */
export function TraceById({
  traceId,
  spanId,
  firstPage,
}: {
  traceId: string;
  spanId?: string;
  firstPage?: LightTrace;
}) {
  const { data, isLoading, error, isPlaceholderData } = useTraceLightSpans({
    traceId,
    queryOptions: { placeholderData: firstPage },
  });
  if (isLoading) return <TracePanelSpansSkeleton />;
  if (error) return <TracePanelSpansError error={error} />;
  if (!data) return <DataPanel.NoData>Trace not found.</DataPanel.NoData>;
  return (
    <OpenedTrace
      // A span picked in one trace means nothing in the next one.
      key={traceId}
      traceId={traceId}
      spans={data.spans}
      // The host's first page stands in while the rest loads; only the loaded trace can come up short.
      spanCount={isPlaceholderData ? undefined : spanCountOf(data)}
      spanId={spanId}
    />
  );
}

/** An opened trace with a way back to the list it was opened from. */
export function TraceView({
  traceId,
  spanId,
  backLabel = 'Back to the list',
  onBack,
}: {
  traceId: string;
  spanId?: string;
  backLabel?: string;
  onBack: () => void;
}) {
  return (
    <div className="flex flex-col">
      <div className="px-3 pt-3">
        <button type="button" className="text-body-sm underline" onClick={onBack}>
          {backLabel}
        </button>
      </div>
      <TraceById traceId={traceId} spanId={spanId} />
    </div>
  );
}
