import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { Panel } from 'react-resizable-panels';

import { useTraceSearchResult } from '../../hooks/use-trace-search';
import type { TraceSearchResult } from '../../hooks/use-trace-search';
import type { TraceSpanRecord } from '../../types';
import { getSignalLabel, getSpanSignal } from '../../utils/span-signal';
import { formatHierarchicalSpans } from '../format-hierarchical-spans';
import type { TraceStreamingTimings } from '../trace-span-timeline';
import type { TraceSpanTreeProps } from '../trace-span-tree';
import { TraceSpanTreeSkeleton } from '../trace-span-tree-skeleton';
import { TracesErrorContent } from '../traces-error-content';
import { useTracePanel } from './trace-panel-context';
import type { TracePanelSpan } from './trace-panel-context';
import { TracePanelSpanRows } from './trace-panel-span-rows';
import { Button } from '@/ds/components/Button';
import { formatStopReasonContextValue } from '@/ds/components/DataList/TracesDataList/trace-outcome';
import { DataPanel } from '@/ds/components/DataPanel';
import { Notice } from '@/ds/components/Notice';
import { Txt } from '@/ds/components/Txt';
import { IconCodeTree } from '@/ds/icons/central/IconCodeTree';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { IconGanttChart } from '@/ds/icons/central/IconGanttChart';
import { IconMagnifyingGlass } from '@/ds/icons/central/IconMagnifyingGlass';

const NO_SPANS: TracePanelSpan[] = [];

/** The signal that started each agent run, by span id, read from the full spans. */
function getSignalLabels(traceSpans: TraceSpanRecord[] | undefined): Map<string, string> {
  const labels = new Map<string, string>();
  for (const span of traceSpans ?? []) {
    const signal = getSpanSignal(span);
    const label = signal && getSignalLabel(signal);
    if (label) labels.set(span.spanId, label);
  }
  return labels;
}

/** The error a span recorded, when it has the `{ name?, message }` shape spans store. */
function getSpanError(error: unknown): { name?: string; message: string } | undefined {
  if (typeof error !== 'object' || error === null || !('message' in error) || typeof error.message !== 'string') {
    return undefined;
  }
  const name = 'name' in error && typeof error.name === 'string' ? error.name : undefined;
  return { name, message: error.message };
}

export interface TracePanelMainProps {
  /** The bar above the spans, typically a `TracePanel.SpansToolbar`. */
  toolbar?: ReactNode;
  /** Above the spans, e.g. `TracePanel.RootError`. */
  notices?: ReactNode;
  /** Typically a `TracePanel.Spans`. */
  spans: ReactNode;
}

/**
 * The main column: toolbar, then notices above the spans. It only lays its slots out: the part in `spans`
 * knows its data, so it draws its own loading and empty states (`TracePanel.Spans` says when a trace has no span).
 */
export function TracePanelMain({ toolbar, notices, spans }: TracePanelMainProps) {
  return (
    <>
      {toolbar}
      <DataPanel.Content>
        {notices}
        {spans}
      </DataPanel.Content>
    </>
  );
}

export interface TracePanelSpansToolbarProps {
  /** Typically a `TracePanel.Search`; it fills the bar. */
  search?: ReactNode;
  /** At the end of the bar, e.g. `TracePanel.SpanViewSwitch`. */
  actions?: ReactNode;
}

/**
 * The bar above the spans. The bar itself is the search field: no pill inside the square panel, the
 * bottom rule is its only edge, and keyboard focus lights that rule like a field's rim.
 */
export function TracePanelSpansToolbar({ search, actions }: TracePanelSpansToolbarProps) {
  return (
    <DataPanel.Header className="gap-1 border-b border-surface-rim has-[input:focus-visible]:[--surface-rim:var(--field-rim-focus)]">
      {search}
      {actions && <div className="ml-auto flex shrink-0 items-center gap-0.5">{actions}</div>}
    </DataPanel.Header>
  );
}

/** The span search field, bound to the root's query; clearing it shows every span again. */
export function TracePanelSearch() {
  const { query, setQuery } = useTracePanel();
  return (
    <>
      <IconMagnifyingGlass aria-hidden className="ml-1 size-icon-md shrink-0 text-muted-foreground" />
      <input
        type="search"
        aria-label="Search spans"
        placeholder="Search spans"
        value={query}
        onChange={event => setQuery(event.target.value)}
        className="h-full min-w-0 flex-1 bg-transparent px-1.5 text-label text-foreground outline-hidden placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:appearance-none"
      />
      {query && (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Clear search"
          className="rounded-md"
          onClick={() => setQuery('')}
        >
          <IconCrossMedium />
        </Button>
      )}
    </>
  );
}

const SPAN_VIEWS = [
  { view: 'tree', label: 'Span tree', icon: <IconCodeTree /> },
  { view: 'timeline', label: 'Timeline', icon: <IconGanttChart /> },
] as const;

/** Switches the spans between the tree and the timeline, as flat square icons. */
export function TracePanelSpanViewSwitch() {
  const { spanView, setSpanView } = useTracePanel();
  return (
    <div role="group" aria-label="Span view" className="flex shrink-0 items-center gap-0.5">
      {SPAN_VIEWS.map(({ view, label, icon }) => (
        <Button
          key={view}
          size="icon-sm"
          variant={spanView === view ? 'subtle' : 'ghost'}
          aria-label={label}
          aria-pressed={spanView === view}
          tooltip={label}
          className="rounded-md"
          onClick={() => setSpanView(view)}
        >
          {icon}
        </Button>
      ))}
    </div>
  );
}

export interface TracePanelSpansProps {
  /** Span ids to feature; every other span is faded, and the last one is brought into view. */
  featuredSpanIds?: string[];
  /** Time to first chunk and token of the root, marked on the timeline (left off for a branch). */
  streamingTimings?: Omit<TraceStreamingTimings, 'startedAt'>;
  /** What the host's own search found for the root's query; omitted, the spans are searched here. */
  results?: TraceSearchResult<TracePanelSpan>;
  /** Every span with its payload (`getTrace`): rows a signal started are labelled with it. */
  traceSpans?: TraceSpanRecord[];
  /** Full-width, above the span rows (both layouts). */
  leading?: ReactNode;
  /** A cell at the end of each row of the span tree. */
  renderRowTrailing?: TraceSpanTreeProps['renderTrailing'];
}

/**
 * The trace's spans as a tree or a timeline (the root's span layout), filtered by the search. Both
 * layouts share the selection and the expanded rows. They stay mounted with no match, because the
 * search field must stay reachable to clear the query. A trace that settled with no span says so instead.
 */
export function TracePanelSpans({
  featuredSpanIds,
  streamingTimings,
  results,
  traceSpans,
  leading,
  renderRowTrailing,
}: TracePanelSpansProps) {
  const { spans, anchorSpanId, rootSpan, query } = useTracePanel();

  const labels = useMemo(() => getSignalLabels(traceSpans), [traceSpans]);
  // Kept stable: the search and the tree are rebuilt whenever the spans change identity.
  const labelledSpans = useMemo(() => {
    if (labels.size === 0) return spans ?? NO_SPANS;
    return (spans ?? NO_SPANS).map(span => {
      const signalLabel = labels.get(span.spanId);
      return signalLabel ? { ...span, signalLabel } : span;
    });
  }, [spans, labels]);
  // A host that searches itself hands the results down, so no haystack is built here.
  const localSearch = useTraceSearchResult(results ? NO_SPANS : labelledSpans, query);
  const { results: matches, payloadOnlyMatchIds } = results ?? localSearch;

  const hierarchicalSpans = useMemo(
    () =>
      formatHierarchicalSpans(
        // Carried on the span rather than drilled as a prop: the tree is rendered several components deeper.
        matches.map(span => ({ ...span, matchedInPayloadOnly: payloadOnlyMatchIds.has(span.spanId) })),
        anchorSpanId,
      ),
    [matches, payloadOnlyMatchIds, anchorSpanId],
  );

  if (!spans?.length) return <DataPanel.NoData>No spans found for this trace.</DataPanel.NoData>;

  const rootTimings =
    streamingTimings && rootSpan && !anchorSpanId ? { ...streamingTimings, startedAt: rootSpan.startedAt } : undefined;

  return (
    <>
      {/* A new query starts from every row expanded, so the reader's collapses never hide a match. */}
      <TracePanelSpanRows
        key={query}
        hierarchicalSpans={hierarchicalSpans}
        featuredSpanIds={featuredSpanIds}
        streamingTimings={rootTimings}
        leading={leading}
        renderRowTrailing={renderRowTrailing}
      />
      {hierarchicalSpans.length === 0 && <DataPanel.NoData>No spans match your search.</DataPanel.NoData>}
    </>
  );
}

/** The spans while the host loads the trace: render it in the main column's `spans` slot. */
export function TracePanelSpansSkeleton() {
  return <TraceSpanTreeSkeleton />;
}

export interface TracePanelSpansErrorProps {
  /** The error the host's request for the trace's spans failed with. */
  error: unknown;
}

/** The span tree's place when the host's request for the trace's spans failed. */
export function TracePanelSpansError({ error }: TracePanelSpansErrorProps) {
  return (
    <div className="flex min-h-32 items-center justify-center p-4">
      <TracesErrorContent error={error} resource="trace" errorTitle="Failed to load trace" />
    </div>
  );
}

/** The outcomes that mean the runtime stopped the run before it finished, titled for the notice. */
const STOPPED_RUN_TITLES: Partial<Record<string, string>> = {
  blocked: 'The run was blocked',
  limit: 'The run hit a limit',
  abort: 'The run was aborted',
  interrupted: 'The run was interrupted',
};

/**
 * Why the trace failed or was stopped, from its root span, with a way to open that span. A stopped run
 * (blocked by a guardrail, cut at a limit…) ends without an error, so its recorded outcome and stop reason
 * say why. Renders nothing for a trace that ended normally.
 */
export function TracePanelRootError() {
  const { rootSpan, selectSpan } = useTracePanel();
  if (!rootSpan) return null;
  const action = <Notice.Button onClick={() => selectSpan(rootSpan.spanId)}>View details</Notice.Button>;

  const rootError = getSpanError(rootSpan.error);
  if (rootError) {
    return (
      <Notice variant="destructive" title={rootError.name ?? 'Error'} action={action} className="mb-4">
        <Notice.Message className="line-clamp-3">{rootError.message}</Notice.Message>
      </Notice>
    );
  }

  const stoppedTitle = rootSpan.outcome ? STOPPED_RUN_TITLES[rootSpan.outcome.toLowerCase()] : undefined;
  if (!stoppedTitle) return null;
  const facts = Object.entries(rootSpan.stopReasonContext ?? {})
    .filter(([, value]) => value != null)
    .map(([key, value]) => `${key}: ${formatStopReasonContextValue(value)}`);
  return (
    <Notice variant="warning" title={stoppedTitle} action={action} className="mb-4">
      {rootSpan.stopReason && (
        <Notice.Message className="flex flex-wrap gap-x-2">
          <Txt as="span" variant="body-sm" font="mono">
            {rootSpan.stopReason}
          </Txt>
          {facts.map(fact => (
            <Txt key={fact} as="span" variant="body-sm" tone="muted">
              {fact}
            </Txt>
          ))}
        </Notice.Message>
      )}
    </Notice>
  );
}

/** Tells readers outside Studio that scoring and datasets live there. */
export function TracePanelUnavailableFeaturesNotice() {
  return (
    <Notice variant="info" className="mb-6">
      <Notice.Message>
        Evaluating traces and saving them as dataset items is available in Mastra Studio (local or deployed).
      </Notice.Message>
    </Notice>
  );
}
