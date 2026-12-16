import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { is404NotFoundError } from '@mastra/react/hooks/query';
import { useScorers, useTraceSpanScores, useTriggerScorer } from '@mastra/react/hooks/scores';
import {
  useCreateFeedback,
  useFetchTraceSpans,
  useOpenTraceUsage,
  useSpanDetail,
  useThreadHasOtherTraces,
  useTraceAsItemData,
  useTraceColumnPreferencesStorageKey,
  useTraceFeedback,
  useTraceFilterSuggestions,
  useTraceMetadataFilterFields,
  useTraceOrBranchSpans,
  useTracesCapabilities,
  useTracesHistogram,
  useTracesListSource,
  useTraceSpans,
  useTraceUsage,
} from '@mastra/react/hooks/traces';
import { createContext, useContext, useState } from 'react';
import type { ReactNode } from 'react';
import { useStudioTraceNavigation } from '../../../hooks/use-studio-trace-navigation';
import { useTraceColumnPreferences } from '../../../hooks/use-trace-column-preferences';
import { useTracesDiscoveryRequest } from '../../../hooks/use-traces-discovery-request';
import { useTracesFilterSuggestionsRequest } from '../../../hooks/use-traces-filter-suggestions-request';
import { useTracesHistogramRequest } from '../../../hooks/use-traces-histogram-request';
import { useTracesListRequest } from '../../../hooks/use-traces-list-request';
import type { TraceUsageSummary } from '../../../trace-list-columns';
import { renderRecordedToolCall } from '../../__tests__/recorded-tool-call';
import { FeedbackThread } from '../../feedback-thread';
import { SpanDataPanel, SpanDataPanelError, SpanDataPanelNotFound, SpanDataPanelSkeleton } from '../../span-data-panel';
import { TracePanel, useTracePanel } from '../../trace-panel';
import { getTraceThreadId } from '../../trace-thread-context';
import { TraceThreadPanelView } from '../../trace-thread-panel-view';
import { TracesPageSkeleton } from '../../traces-page-skeleton';
import {
  TracesExplorer,
  resolveTraceUsageColumns,
  resolveTracesSupport,
  useTraceUsageColumns,
  useTracesColumns,
  useTracesConfig,
  useTracesExplorerPanel,
  useTracesList,
  useTracesSelection,
} from '../index';
import type {
  TracesExplorerFeatures,
  TracesExplorerLayoutProps,
  TracesExplorerRootProps,
  TracesExplorerScope,
  TracesFilters,
  TracesMetricsSupport,
  TracesRootSource,
  TracesSelection,
} from '../index';
import { SessionExpired } from '@/domains/auth/components/session-expired';
import { StudioAddDatasetItemDialog } from '@/domains/datasets/components/__tests__/studio-add-dataset-item-dialog';
import { traceAsDatasetItemValues } from '@/domains/observability/components/trace-as-dataset-item';
import { useObservabilitySavedViews } from '@/domains/observability/saved-views';
import type { UseObservabilitySavedViewsArgs } from '@/domains/observability/saved-views';
import { useHostSavedViewRecords } from '@/domains/observability/saved-views/__tests__/fixtures/use-host-saved-view-records';
import { StudioScoreAsItemDialog } from '@/domains/scores/components/__tests__/studio-score-as-item-dialog';
import { TraceScoresListView } from '@/domains/scores/components/trace-scores-list-view';
import { LoadingMore } from '@/ds/components/LoadingMore';
import { downloadJson } from '@/lib/file';
import { useLinkComponent } from '@/lib/framework';

/*
 * The traces explorer composed as Studio's traces page composes it: the data hooks of
 * `@mastra/react/hooks/traces` (through the Mastra client), asked what the explorer's request hooks derive,
 * feed the explorer's parts, which never fetch themselves. Each component that
 * calls a data hook picks, right there, the part's skeleton while it loads, its error part when it failed,
 * or the part with the records: `StudioTracesExplorer` for the capabilities, the list and the filter fields,
 * each Studio part below for the records it draws. Specs that check Studio end to end render it against MSW.
 */

/** What the Studio parts build their requests from: the page's state, never a request's state. */
type StudioInputs = {
  selection: TracesSelection;
  filters: TracesFilters;
  capabilities: GetObservabilityCapabilitiesResponse;
  features?: TracesExplorerFeatures;
  rootSource?: TracesRootSource;
  traceHref?: (traceId: string) => string;
};

const StudioInputsContext = createContext<StudioInputs | null>(null);

const useStudioInputs = () => {
  const inputs = useContext(StudioInputsContext);
  if (!inputs) throw new Error('Studio parts must be rendered inside <StudioTracesExplorer>');
  return inputs;
};

/** What a host's own list error gets: the error, a retry, and whether a request is in flight. */
export type StudioErrorRenderArgs = { error: Error; refetch: () => void; isFetching: boolean };

export type StudioTracesExplorerProps = Pick<
  TracesExplorerRootProps,
  'selection' | 'filters' | 'onChange' | 'sort' | 'onSortChange' | 'rootSource' | 'feedbackOptions' | 'initialFilters'
> & {
  scope?: TracesExplorerScope;
  metricsSupport: TracesMetricsSupport;
  features?: TracesExplorerFeatures;
  /** Builds the href of the dedicated trace page; without it the drawer offers no "Open trace page". */
  traceHref?: (traceId: string) => string;
  /** The page frame (breadcrumbs, tabs, pinned controls); omitted, the bare body, as under a shared layout. */
  frame?: Omit<TracesExplorerLayoutProps, 'children'>;
  /** Controls above the list, e.g. `<StudioFilterBar />`. */
  toolbar?: ReactNode;
  /** Between the toolbar and the list, e.g. `<StudioHistogram />`. */
  chart?: ReactNode;
  /** Renders the list error; defaults to `TracesExplorer.ListError`. */
  renderError?: (args: StudioErrorRenderArgs) => ReactNode;
  /** Next to the list, e.g. `<StudioPanel />`. */
  children?: ReactNode;
};

/**
 * The explorer with Studio's records. It calls the data hooks of the page (capabilities, list, filter
 * fields) and picks every state right here: the page skeleton until the capabilities answer, the body's
 * skeleton until the fields are discovered, the list's skeleton, its error and its paging footer.
 */
export function StudioTracesExplorer({
  selection,
  filters,
  onChange,
  sort,
  onSortChange,
  scope,
  metricsSupport,
  features,
  rootSource,
  feedbackOptions,
  initialFilters,
  traceHref,
  frame,
  toolbar,
  chart,
  renderError,
  children,
}: StudioTracesExplorerProps) {
  const capabilities = useTracesCapabilities();
  const columns = useTraceColumnPreferences({ storageKey: useTraceColumnPreferencesStorageKey() });
  const list = useTracesListSource(
    useTracesListRequest({
      filters,
      sort,
      columns: columns.preferences,
      capabilities: capabilities.data,
      features,
      rootSource,
    }),
  );
  const discovery = useTraceMetadataFilterFields(
    useTracesDiscoveryRequest({ filters, capabilities: capabilities.data, features }),
  );
  const { usageEnabled } = resolveTraceUsageColumns(
    columns.preferences,
    metricsSupport,
    resolveTracesSupport(capabilities.data, features),
  );
  const { data: usage } = useTraceUsage({
    traceIds: (list.data ?? []).map(trace => trace.traceId),
    enabled: usageEnabled && !!list.data,
    // Refreshes with the list's polling.
    autoRefetch: list.autoRefetch,
  });

  if (capabilities.isLoading) return <TracesPageSkeleton columnPreferences={columns.preferences} />;

  const inputs: StudioInputs = {
    selection,
    filters,
    capabilities: capabilities.data,
    features,
    rootSource,
    traceHref,
  };
  // A failed page waits for the reader's retry, instead of asking again on every scroll.
  const canLoadMore = list.hasNextPage && !list.error && !list.isFetching;
  // The rows loaded before a failed page stay above its retry.
  const pageFailed = list.isFetchNextPageError && !list.isFetching;
  const footer = (
    <>
      <LoadingMore loading={list.isFetchingNextPage} label="Loading more traces" />
      {pageFailed && <TracesExplorer.LoadMoreError onRetry={list.fetchNextPage} />}
      {canLoadMore && <TracesExplorer.LoadMore onLoadMore={list.fetchNextPage} />}
    </>
  );
  const listError =
    list.error &&
    !list.isFetchNextPageError &&
    (renderError ? (
      renderError({ error: list.error, refetch: list.refetch, isFetching: list.isFetching })
    ) : (
      <TracesExplorer.ListError sessionExpired={<SessionExpired />} error={list.error} />
    ));
  const tracesList = (
    <TracesExplorer.List>
      <TracesExplorer.ListHeader />
      <TracesExplorer.ListEmpty />
      <TracesExplorer.ListRows usage={usage} />
      {footer}
    </TracesExplorer.List>
  );
  const listSlot = list.isLoading ? <TracesExplorer.ListSkeleton /> : tracesList;
  const body = discovery.isLoading ? (
    <TracesExplorer.Skeleton />
  ) : (
    <TracesExplorer.Body toolbar={toolbar} chart={chart} fallback={listError}>
      {listSlot}
      {children}
    </TracesExplorer.Body>
  );

  return (
    <StudioInputsContext.Provider value={inputs}>
      <TracesExplorer
        selection={selection}
        filters={filters}
        onChange={onChange}
        sort={sort}
        onSortChange={onSortChange}
        columns={columns.preferences}
        onColumnsChange={columns.setPreferences}
        capabilities={capabilities.data}
        traces={list.data}
        discovery={discovery}
        scope={scope}
        metricsSupport={metricsSupport}
        features={features}
        rootSource={rootSource}
        feedbackOptions={feedbackOptions}
        initialFilters={initialFilters}
      >
        {frame ? (
          // The pinned controls wait with the body for the filter fields; the tabs do not.
          <TracesExplorer.Layout {...frame} actionRow={discovery.isLoading ? undefined : frame.actionRow}>
            {body}
          </TracesExplorer.Layout>
        ) : (
          body
        )}
      </TracesExplorer>
    </StudioInputsContext.Provider>
  );
}

/** `TracesExplorer.SavedViews` with the views of the store above, over the explorer's columns. */
export function StudioSavedViews(urlState: Pick<UseObservabilitySavedViewsArgs, 'searchParams' | 'setSearchParams'>) {
  const columns = useTracesColumns();
  const store = useHostSavedViewRecords('traces');
  const views = useObservabilitySavedViews({ page: 'traces', store, ...urlState, columns });
  if (!views) return null;
  return <TracesExplorer.SavedViews views={views} />;
}

/** `TracesExplorer.FilterBar` with Studio's suggestions. */
export function StudioFilterBar() {
  const { filters, capabilities, features } = useStudioInputs();
  const suggestions = useTraceFilterSuggestions(useTracesFilterSuggestionsRequest({ filters, capabilities, features }));
  return <TracesExplorer.FilterBar suggestions={suggestions} />;
}

/** `TracesExplorer.Histogram` with Studio's counts, or its skeleton or error. */
export function StudioHistogram() {
  const { filters, capabilities, features, rootSource } = useStudioInputs();
  const { data, isLoading, isUpdating, error } = useTracesHistogram(
    useTracesHistogramRequest({ filters, capabilities, features, rootSource }),
  );
  if (isLoading) return <TracesExplorer.HistogramSkeleton />;
  if (error) return <TracesExplorer.HistogramError />;
  // The store can't count these filters: no chart.
  if (!data) return null;
  const chart = <TracesExplorer.Histogram data={data} />;
  if (isUpdating) return <TracesExplorer.HistogramUpdating>{chart}</TracesExplorer.HistogramUpdating>;
  return chart;
}

export type StudioPanelProps = {
  /** The host's own span view in place of the explorer's span tree. */
  spans?: ReactNode;
  /** Offers "Add to dataset" with the dataset dialog. Defaults to on. */
  withDatasetDialog?: boolean;
  /** Keeps the span column open with no span selected. */
  keepSpan?: boolean;
};

/**
 * `TracesExplorer.Panel` composed the way Studio composes it, each slot loading what it draws through the
 * Mastra client and picking its skeleton, error or part.
 */
export function StudioPanel({ spans: ownSpans, withDatasetDialog = true, keepSpan }: StudioPanelProps) {
  const { selection, capabilities, features, traceHref } = useStudioInputs();
  const support = resolveTracesSupport(capabilities, features);
  const { usageEnabled } = useTraceUsageColumns();
  const { rows } = useTracesList();
  const trace = useTraceOrBranchSpans({ traceId: selection.traceId ?? null, listMode: 'traces', anchorSpanId: null });
  const usage = useOpenTraceUsage({
    traceId: selection.traceId,
    listedTraceIds: (rows ?? []).map(row => row.traceId),
    enabled: usageEnabled && !!rows,
  });
  const studioNavigation = useStudioTraceNavigation();
  const { navigate } = useLinkComponent();
  const navigation = {
    ...studioNavigation,
    onOpenTrace: traceHref ? (id: string) => navigate(traceHref(id)) : undefined,
  };
  return (
    <TracesExplorer.Panel
      spans={trace.spans}
      anchorSpanId={trace.anchorSpanId}
      navigation={navigation}
      keepSpan={keepSpan}
    >
      <TracesExplorer.PanelFrame
        header={
          <TracePanel.Header
            navigation={<TracesExplorer.PanelNavigation />}
            title={<TracePanel.TraceId />}
            meta={<StudioMeta usage={usage} />}
            actions={<TracePanel.CloseButton />}
          />
        }
        toolbar={
          <TracePanel.Toolbar
            end={
              <>
                {withDatasetDialog && <TracesExplorer.DatasetButton />}
                <TracePanel.OpenPageButton />
                <StudioDownloadButton />
              </>
            }
          >
            <StudioScoresAction />
            {support.withFeedback && <StudioFeedbackAction />}
          </TracePanel.Toolbar>
        }
        body={<TracePanel.Body main={<StudioMain spans={ownSpans ?? <StudioSpans />} />} span={<StudioSpanDetail />} />}
        dialogs={<StudioScoreDialog />}
      />
      <StudioThreadDrawer />
      <StudioScoreDrawer />
      {withDatasetDialog && <StudioDatasetDialog />}
    </TracesExplorer.Panel>
  );
}

/** The open trace's spans with their payloads, shared by the parts that enrich their view with them. */
function useFullTrace() {
  const { traceId } = useTracePanel();
  return useTraceSpans({ traceId, passive: true, queryOptions: { enabled: !!traceId } });
}

/** The header metadata, held by its skeleton until the trace lands. */
function StudioMeta({ usage }: { usage?: TraceUsageSummary }) {
  const { isLoading } = useFullTrace();
  if (isLoading) return <TracePanel.MetaSkeleton />;
  return (
    <TracePanel.Meta
      entity={<TracePanel.Entity />}
      status={<TracePanel.Status />}
      stats={<TracePanel.Stats usage={usage} />}
    />
  );
}

function StudioSpans() {
  const { data, isLoading, error } = useFullTrace();
  if (isLoading) return <TracePanel.SpansSkeleton />;
  if (error) return <TracePanel.SpansError sessionExpired={<SessionExpired />} error={error} />;
  return <TracesExplorer.Spans traceSpans={data?.spans} />;
}

/** The main column, offering the Messages tab only on an agent turn of a thread. */
function StudioMain({ spans }: { spans: ReactNode }) {
  const { rootSpan, anchorSpanId } = useTracePanel();
  const isThreadTurn = !!getTraceThreadId(rootSpan, anchorSpanId);
  return (
    <TracePanel.Main
      search={<TracePanel.Search />}
      messages={isThreadTurn ? <StudioMessages /> : undefined}
      notices={<TracePanel.RootError />}
      spans={spans}
    />
  );
}

function StudioMessages() {
  const { highlightSpans } = useTracesSelection();
  const { rootSpan, anchorSpanId } = useTracePanel();
  const threadId = getTraceThreadId(rootSpan, anchorSpanId);
  const threadHasOtherTraces = useThreadHasOtherTraces({ threadId, queryOptions: { enabled: !!threadId } });
  const { data, isLoading, error } = useFullTrace();
  if (isLoading) return <TracePanel.MessagesSkeleton />;
  if (error) return <TracePanel.MessagesError sessionExpired={<SessionExpired />} error={error} />;
  if (!data) return null;
  return (
    <TracePanel.Messages
      renderToolCall={renderRecordedToolCall}
      spans={data.spans}
      onHighlightSpans={highlightSpans}
      leading={threadHasOtherTraces && <TracesExplorer.OpenFullThreadButton />}
    />
  );
}

/** The toolbar's Feedback popover: the count loads with the trace, the thread only once opened. */
function StudioFeedbackAction() {
  const { traceId } = useTracePanel();
  const feedback = useTraceFeedback({ traceId, queryOptions: { enabled: !!traceId } });
  return (
    <TracePanel.Feedback count={feedback.data?.pagination?.total}>
      <StudioFeedback />
    </TracePanel.Feedback>
  );
}

/**
 * The toolbar's Scores popover: the count loads with the trace, the list only once opened. Picking a score
 * closes the popover, as Studio does, so it never stays above the score drawer.
 */
function StudioScoresAction() {
  const { traceId, rootSpan, setScoresOpen } = useTracePanel();
  const { selectScore } = useTracesSelection();
  const spanId = rootSpan?.spanId ?? '';
  const firstPage = useTraceSpanScores({ traceId, spanId, page: 0, queryOptions: { enabled: !!traceId && !!spanId } });
  return (
    <TracePanel.Scores count={firstPage.data?.pagination?.total} action={<TracePanel.ScoreButton />}>
      <StudioScores
        traceId={traceId}
        spanId={spanId}
        onScoreSelect={scoreId => {
          setScoresOpen(false);
          selectScore(scoreId);
        }}
      />
    </TracePanel.Scores>
  );
}

/** The root span's scores, a page at a time: Studio owns the query and the page index. */
function StudioScores({
  traceId,
  spanId,
  onScoreSelect,
}: {
  traceId: string;
  spanId: string;
  onScoreSelect: (scoreId: string) => void;
}) {
  const [page, setPage] = useState(0);
  const scores = useTraceSpanScores({ traceId, spanId, page, queryOptions: { enabled: !!traceId && !!spanId } });
  if (scores.isLoading) return <TraceScoresListView.Skeleton />;
  if (!scores.data) return <TraceScoresListView.Empty />;
  return <TraceScoresListView scores={scores.data} onScoreSelect={onScoreSelect} onPageChange={setPage} />;
}

function StudioFeedback() {
  const { traceId } = useTracePanel();
  const { feedbackOptions } = useTracesConfig();
  const create = useCreateFeedback({
    traceId,
    contextMode: feedbackOptions?.contextMode,
    feedbackUserId: feedbackOptions?.feedbackUserId,
  });
  return (
    // Keyed by trace, so a draft typed for one trace never carries into the next.
    <FeedbackThread key={traceId}>
      <FeedbackThread.Composer onSubmit={text => create.mutateAsync({ text })} />
      <StudioFeedbackList />
    </FeedbackThread>
  );
}

/** The trace's page of feedback under the composer: it loads the page, so it picks the state. */
function StudioFeedbackList() {
  const { traceId } = useTracePanel();
  const feedback = useTraceFeedback({ traceId, queryOptions: { enabled: !!traceId } });
  if (feedback.isLoading) return <FeedbackThread.ListSkeleton />;
  if (feedback.error) return <FeedbackThread.ListError onRetry={() => void feedback.refetch()} />;
  if (!feedback.data) return null;
  return <FeedbackThread.Items items={feedback.data.feedback} />;
}

/** The record of the span open in the panel. */
function useOpenSpanDetail() {
  const { traceId, selectedSpanId } = useTracePanel();
  return useSpanDetail({
    traceId,
    spanId: selectedSpanId,
    queryOptions: { enabled: !!traceId && !!selectedSpanId },
  });
}

function StudioSpanDetail() {
  const { data } = useOpenSpanDetail();
  const traceSpans = useFullTrace().data?.spans;
  return (
    <TracePanel.SpanDetail span={data?.span} fallback={<StudioSpanDetailState />}>
      <SpanDataPanel.Tab value="details">
        <SpanDataPanel.Details />
      </SpanDataPanel.Tab>
      <SpanDataPanel.Tab value="input">
        <SpanDataPanel.Input />
      </SpanDataPanel.Tab>
      <SpanDataPanel.Tab value="output">
        <SpanDataPanel.Output renderToolCall={renderRecordedToolCall} traceSpans={traceSpans} />
      </SpanDataPanel.Tab>
    </TracePanel.SpanDetail>
  );
}

/** Where the open span's tabs go before its record lands: loading, failed, or unknown to the store. */
function StudioSpanDetailState() {
  const { isLoading, error } = useOpenSpanDetail();
  if (isLoading) return <SpanDataPanelSkeleton />;
  if (error && !is404NotFoundError(error))
    return <SpanDataPanelError sessionExpired={<SessionExpired />} error={error} />;
  return <SpanDataPanelNotFound />;
}

function StudioScoreDialog() {
  return (
    <TracePanel.ScoreDialog>
      <StudioScorerPicker />
    </TracePanel.ScoreDialog>
  );
}

/** Mounted only while the dialog is open, so the scorers load when the reader asks to score. */
function StudioScorerPicker() {
  const scorers = useScorers();
  const triggerScorer = useTriggerScorer();
  if (scorers.isLoading) return <TracePanel.ScorerPickerSkeleton />;
  if (scorers.error) return <TracePanel.ScorerPickerError />;
  if (!scorers.data) return null;
  return <TracePanel.ScorerPicker scorers={scorers.data} onTriggerScorer={triggerScorer.mutateAsync} />;
}

/** Studio's download (its `useDownloadTraceJson`), less the toasts. */
function StudioDownloadButton() {
  const fetchTraceSpans = useFetchTraceSpans();
  const download = async (traceId: string) => downloadJson(`trace-${traceId}.json`, await fetchTraceSpans(traceId));
  return <TracePanel.DownloadButton onDownload={download} />;
}

/** The trace's thread, stacked above the trace drawer; its turns are Studio's own composition, not under test here. */
function StudioThreadDrawer() {
  const { thread } = useTracesExplorerPanel();
  return <TraceThreadPanelView {...thread} />;
}

function StudioScoreDrawer() {
  const { traceId, rootSpan } = useTracePanel();
  const { navigate, paths } = useLinkComponent();
  const { data } = useTraceSpanScores({
    traceId,
    spanId: rootSpan?.spanId,
    queryOptions: { enabled: !!traceId && !!rootSpan },
  });
  return (
    <TracesExplorer.ScoreDrawer
      scores={data?.scores}
      onOpenTrace={(id, spanId) => navigate(paths.traceLink(id, spanId))}
      renderDatasetDialog={dialog => <StudioScoreAsItemDialog {...dialog} />}
    />
  );
}

/** Studio's dataset dialog: the trace loads once the dialog is asked for, which opens once it has. */
function StudioDatasetDialog() {
  const { datasetDialog } = useTracesExplorerPanel();
  const { isOpen, traceId, rootSpanId, onClose } = datasetDialog;
  const data = useTraceAsItemData({ traceId, rootSpanId, enabled: isOpen });
  const { initialValues, source } = traceAsDatasetItemValues({
    traceId,
    rootSpan: data.rootSpan,
    trajectory: data.trajectory,
  });
  return (
    <StudioAddDatasetItemDialog
      {...initialValues}
      source={source}
      open={isOpen && !data.isLoading}
      onOpenChange={open => {
        if (!open) onClose();
      }}
    />
  );
}
