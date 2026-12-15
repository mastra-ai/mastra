import { useMemo } from 'react';
import type { ReactNode } from 'react';

import { useTraceSearchResult } from '../../hooks/use-trace-search';
import type { TraceSearchResult } from '../../hooks/use-trace-search';
import type { TraceSpanRecord } from '../../types';
import { getSignalLabel, getSpanSignal } from '../../utils/span-signal';
import { formatHierarchicalSpans } from '../format-hierarchical-spans';
import type { TraceStreamingTimings } from '../trace-span-timeline';
import type { TraceSpanTreeProps } from '../trace-span-tree';
import { TraceSpanTreeSkeleton } from '../trace-span-tree-skeleton';
import { useTracePanel } from './trace-panel-context';
import type { TracePanelSpan, TraceSpanView } from './trace-panel-context';
import { TracePanelSpanRows } from './trace-panel-span-rows';
import { getStopReasonFacts, getStoppedOutcome } from '@/ds/components/DataList/TracesDataList/trace-outcome';
import { DataPanel } from '@/ds/components/DataPanel';
import { LoadErrorState } from '@/ds/components/LoadErrorState';
import { Notice } from '@/ds/components/Notice';
import { SearchInput } from '@/ds/components/SearchInput';
import { Tab, TabContent, TabList, Tabs } from '@/ds/components/Tabs';
import { Txt } from '@/ds/components/Txt';
import { IconChatBubble7 } from '@/ds/icons/central/IconChatBubble7';
import { IconCodeTree } from '@/ds/icons/central/IconCodeTree';
import { IconGanttChart } from '@/ds/icons/central/IconGanttChart';
import { Icon } from '@/ds/icons/Icon';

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
  /** Above the spans on the Timeline and Span tree tabs, typically a `TracePanel.Search`. */
  search?: ReactNode;
  /** Above the spans, e.g. `TracePanel.RootError`. */
  notices?: ReactNode;
  /** Typically a `TracePanel.Spans`. */
  spans: ReactNode;
  /** Offers a Messages tab showing it, typically a `TracePanel.Messages` (or its skeleton or error). */
  messages?: ReactNode;
  /** At the end of the tab row. */
  actions?: ReactNode;
}

type TraceMainTab = TraceSpanView | 'messages';

/**
 * The main column: one tab per way to read the trace (Span tree, the default, Timeline, and Messages when the host offers
 * them), then the search and notices above the spans, or the messages. It only lays its slots out: the part in
 * `spans` knows its data, so it draws its own loading and empty states (`TracePanel.Spans` says when a trace
 * has no span).
 */
export function TracePanelMain({ search, notices, spans, messages, actions }: TracePanelMainProps) {
  const { spanView, setSpanView, mainView, setMainView } = useTracePanel();
  const showMessages = !!messages && mainView === 'messages';
  const tab: TraceMainTab = showMessages ? 'messages' : spanView;
  const pick = (value: TraceMainTab) => {
    if (value === 'messages') {
      setMainView('messages');
      return;
    }
    setSpanView(value);
    setMainView('spans');
  };

  return (
    // `fill`: the tab row sits over the panel, which takes the rest of the column.
    <Tabs<TraceMainTab> defaultTab={tab} value={tab} onValueChange={pick} layout="fill" className="min-h-0 flex-1">
      {/* One row + a shrinkable tab column: the tab list's scroll wrapper is full-width,
            so in a wrapping row it would push the actions onto a second line. `p-2` on every
            side, and the search below only `pb-2`, so the tabs sit in an even 8px frame. */}
      <div className="flex shrink-0 items-center gap-0.5 p-2">
        <div className="min-w-0 flex-1">
          <TabList variant="pill-ghost" size="sm">
            <Tab value="tree">
              <Icon size="xs">
                <IconCodeTree />
              </Icon>
              Span tree
            </Tab>
            <Tab value="timeline">
              <Icon size="xs">
                <IconGanttChart />
              </Icon>
              Timeline
            </Tab>
            {messages && (
              <Tab value="messages">
                <Icon size="xs">
                  <IconChatBubble7 />
                </Icon>
                Messages
              </Tab>
            )}
          </TabList>
        </div>
        {actions && <div className="flex shrink-0 items-center gap-0.5 whitespace-nowrap">{actions}</div>}
      </div>
      {/* One panel whose value follows the open tab, so it is always the selected tab's panel, and switching
            between the tree and the timeline keeps the spans mounted (their expanded rows and scroll). */}
      <TabContent value={tab} flush>
        {/* The panel never scrolls itself: its `DataPanel.Content` does, under the search. */}
        <div className="flex h-full min-h-0 flex-col">
          {showMessages ? (
            <DataPanel.Content flush>{messages}</DataPanel.Content>
          ) : (
            <>
              {search && <div className="shrink-0 px-2 pb-2">{search}</div>}
              <DataPanel.Content>
                {notices}
                {spans}
              </DataPanel.Content>
            </>
          )}
        </div>
      </TabContent>
    </Tabs>
  );
}

/** The span search field, bound to the root's query; clearing it shows every span again. */
export function TracePanelSearch() {
  const { query, setQuery } = useTracePanel();
  return (
    <SearchInput label="Search spans" placeholder="Search spans" size="sm" value={query} onValueChange={setQuery} />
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
  /** A cell at the end of each span row, in both layouts (tree and timeline). */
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
  /** Shown when the session expired (a 401), with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
}

/** The span tree's place when the host's request for the trace's spans failed. */
export function TracePanelSpansError({ error, sessionExpired }: TracePanelSpansErrorProps) {
  return (
    <div className="flex min-h-32 items-center justify-center p-4">
      <LoadErrorState
        variant="inline"
        title="Failed to load trace"
        error={error}
        resource="this trace"
        sessionExpired={sessionExpired}
      />
    </div>
  );
}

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
        <Notice.Message lines={3}>{rootError.message}</Notice.Message>
      </Notice>
    );
  }

  const stopped = getStoppedOutcome(rootSpan.outcome);
  if (!stopped) return null;
  const facts = getStopReasonFacts(rootSpan.stopReasonContext);
  return (
    <Notice variant="warning" title={`The run ${stopped}`} action={action} className="mb-4">
      {rootSpan.stopReason && (
        <Notice.Message>
          <div className="flex flex-wrap gap-x-2">
            <Txt as="span" variant="body-sm" font="mono">
              {rootSpan.stopReason}
            </Txt>
            {facts.map(fact => (
              <Txt key={fact} as="span" variant="body-sm" tone="muted">
                {fact}
              </Txt>
            ))}
          </div>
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
