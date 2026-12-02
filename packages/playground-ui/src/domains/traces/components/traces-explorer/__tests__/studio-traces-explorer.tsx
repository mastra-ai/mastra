import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useScorers, useTraceSpanScores, useTriggerScorer } from '@mastra/react/hooks/scores';
import {
  useCreateFeedback,
  useSpanDetail,
  useThreadHasOtherTraces,
  useTraceFeedback,
  useTraceOrBranchSpans,
  useTraceSpans,
} from '@mastra/react/hooks/traces';
import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import { useDownloadTraceJson } from '../../../hooks/use-download-trace-json';
import { useOpenTraceUsage } from '../../../hooks/use-open-trace-usage';
import { useStudioTraceNavigation } from '../../../hooks/use-studio-trace-navigation';
import { useTraceColumnPreferences } from '../../../hooks/use-trace-column-preferences';
import { useTracesDiscoveryQuery } from '../../../hooks/use-traces-discovery-query';
import { useTracesFilterSuggestionsQuery } from '../../../hooks/use-traces-filter-suggestions-query';
import { useTracesHistogramQuery } from '../../../hooks/use-traces-histogram-query';
import { useTracesListQuery } from '../../../hooks/use-traces-list-query';
import type { TracesListQuery } from '../../../hooks/use-traces-list-query';
import { useTracesUsageQuery } from '../../../hooks/use-traces-usage-query';
import type { TraceColumnPreferences } from '../../../trace-list-columns';
import { FeedbackThread, FeedbackThreadError, FeedbackThreadSkeleton } from '../../feedback-thread';
import { SpanDataPanelNotFound, SpanDataPanelSkeleton } from '../../span-data-panel';
import { TracePanel, useTracePanel } from '../../trace-panel';
import { getTraceThreadId } from '../../trace-thread-context';
import { TraceThreadPanelView } from '../../trace-thread-panel-view';
import { TracesPageSkeleton } from '../../traces-page-skeleton';
import {
  TracesExplorer,
  resolveTraceUsageColumns,
  resolveTracesSupport,
  useTracesColumns,
  useTracesConfig,
  useTracesExplorerPanel,
  useTracesSelection,
} from '../index';
import type {
  TracesExplorerBodyProps,
  TracesExplorerDiscovery,
  TracesExplorerFeatures,
  TracesExplorerLayoutProps,
  TracesExplorerRootProps,
  TracesExplorerScope,
  TracesFilters,
  TracesMetricsSupport,
  TracesRootSource,
  TracesSelection,
} from '../index';
import { TraceDatasetItemDialog } from '@/domains/observability/components/trace-dataset-item-dialog';
import { useTraceAsItemData } from '@/domains/observability/hooks/use-trace-as-item-data';
import { useObservabilitySavedViews } from '@/domains/observability/saved-views';
import type { UseObservabilitySavedViewsArgs } from '@/domains/observability/saved-views';
import { ScoreAsItemDialog } from '@/domains/scores/components/score-as-item-dialog';
import { TraceScoresList } from '@/domains/scores/components/trace-scores-list';
import { useLinkComponent } from '@/lib/framework';

/*
 * The traces explorer composed as Studio's traces page composes it: the Studio data hooks (`use-*-query`,
 * through the Mastra client) feed the explorer's parts, which never fetch themselves. The root's records
 * (capabilities, list, discovery) load with the page; each part's records load in the part wrapper, so
 * they wait for the body to show, like the part. Specs that check Studio end to end render it against MSW.
 */

/** What the part wrappers read their queries from: the page's state and the root's records. */
type StudioInputs = {
  selection: TracesSelection;
  filters: TracesFilters;
  capabilities: GetObservabilityCapabilitiesResponse;
  features?: TracesExplorerFeatures;
  rootSource?: TracesRootSource;
  columns: TraceColumnPreferences;
  metricsSupport: TracesMetricsSupport;
  traceHref?: (traceId: string) => string;
  list: TracesListQuery;
  /** `undefined` while the filter fields are still being discovered. */
  discovery?: TracesExplorerDiscovery;
};

const StudioInputsContext = createContext<StudioInputs | null>(null);

const useStudioInputs = () => {
  const inputs = useContext(StudioInputsContext);
  if (!inputs) throw new Error('Studio parts must be rendered inside <StudioTracesExplorer>');
  return inputs;
};

export type StudioTracesExplorerProps = Pick<
  TracesExplorerRootProps,
  'selection' | 'filters' | 'onChange' | 'sort' | 'onSortChange' | 'rootSource' | 'feedbackOptions' | 'initialFilters'
> & {
  scope?: TracesExplorerScope;
  metricsSupport: TracesMetricsSupport;
  features?: TracesExplorerFeatures;
  /** Builds the href of the dedicated trace page; without it the drawer offers no "Open trace page". */
  traceHref?: (traceId: string) => string;
  children: ReactNode;
};

/** The explorer's root, mounted once the store's capabilities are known; the page skeleton until then. */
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
  children,
}: StudioTracesExplorerProps) {
  const { data: capabilities } = useObservabilityCapabilities();
  const columns = useTraceColumnPreferences();
  const list = useTracesListQuery({
    filters,
    sort,
    columns: columns.preferences,
    capabilities,
    features,
    rootSource,
  });
  const discovery = useTracesDiscoveryQuery({ filters, capabilities, features });

  if (!capabilities) return <TracesPageSkeleton columnPreferences={columns.preferences} />;

  const inputs: StudioInputs = {
    selection,
    filters,
    capabilities,
    features,
    rootSource,
    columns: columns.preferences,
    metricsSupport,
    traceHref,
    list,
    discovery,
  };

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
        capabilities={capabilities}
        rows={list.rows}
        discovery={discovery}
        scope={scope}
        metricsSupport={metricsSupport}
        features={features}
        rootSource={rootSource}
        feedbackOptions={feedbackOptions}
        initialFilters={initialFilters}
      >
        {children}
      </TracesExplorer>
    </StudioInputsContext.Provider>
  );
}

/** What a host's own list error gets: the error, a retry, and whether a request is in flight. */
export type StudioErrorRenderArgs = { error: Error; refetch: () => void; isFetching: boolean };

export type StudioBodyProps = Omit<TracesExplorerBodyProps, 'fallback'> & {
  /** Renders the list error; defaults to `TracesExplorer.ListError`. */
  renderError?: (args: StudioErrorRenderArgs) => ReactNode;
};

/** `TracesExplorer.Body`, held behind the page skeleton while the filter fields are discovered. */
export function StudioBody({ toolbar, chart, renderError, children }: StudioBodyProps) {
  const { discovery, list } = useStudioInputs();
  if (!discovery) return <TracesExplorer.Skeleton />;
  return (
    <TracesExplorer.Body
      toolbar={toolbar}
      chart={chart}
      fallback={list.error && <ListError renderError={renderError} />}
    >
      {children}
    </TracesExplorer.Body>
  );
}

function ListError({ renderError }: Pick<StudioBodyProps, 'renderError'>) {
  const { list } = useStudioInputs();
  if (!list.error) return null;
  if (!renderError) return <TracesExplorer.ListError error={list.error} />;
  return renderError({ error: list.error, refetch: list.refetch, isFetching: list.isFetching });
}

export type StudioLayoutProps = Omit<TracesExplorerLayoutProps, 'children'> & StudioBodyProps;

/** `TracesExplorer.Layout` around `StudioBody`: the tabs stay up while the fields load, the action row waits. */
export function StudioLayout({ breadcrumbs, tabs, actionRow, ...body }: StudioLayoutProps) {
  const { discovery } = useStudioInputs();
  return (
    <TracesExplorer.Layout breadcrumbs={breadcrumbs} tabs={tabs} actionRow={discovery ? actionRow : undefined}>
      <StudioBody {...body} />
    </TracesExplorer.Layout>
  );
}

/** `TracesExplorer.SavedViews` with the views of the store above, over the explorer's columns. */
export function StudioSavedViews(urlState: Pick<UseObservabilitySavedViewsArgs, 'searchParams' | 'setSearchParams'>) {
  const columns = useTracesColumns();
  const views = useObservabilitySavedViews({ page: 'traces', ...urlState, columns });
  if (!views) return null;
  return <TracesExplorer.SavedViews views={views} />;
}

/** `TracesExplorer.FilterBar` with Studio's suggestions. */
export function StudioFilterBar() {
  const { filters, capabilities, features } = useStudioInputs();
  const suggestions = useTracesFilterSuggestionsQuery({ filters, capabilities, features });
  return <TracesExplorer.FilterBar suggestions={suggestions} />;
}

/** `TracesExplorer.Histogram` with Studio's counts, or its skeleton or error. */
export function StudioHistogram() {
  const { filters, capabilities, features, rootSource } = useStudioInputs();
  const histogram = useTracesHistogramQuery({ filters, capabilities, features, rootSource });
  if (!histogram) return null;
  if (histogram.error) return <TracesExplorer.HistogramError />;
  if (!histogram.data) return <TracesExplorer.HistogramSkeleton />;
  return <TracesExplorer.Histogram data={histogram.data} />;
}

/** `TracesExplorer.List` with Studio's usage and paging, or its skeleton until the first page lands. */
export function StudioList() {
  const { capabilities, features, columns, metricsSupport, list } = useStudioInputs();
  const { usageEnabled } = resolveTraceUsageColumns(
    columns,
    metricsSupport,
    resolveTracesSupport(capabilities, features),
  );
  const traceIds = (list.rows ?? []).map(row => row.traceId);
  const usage = useTracesUsageQuery({ traceIds, enabled: usageEnabled && !!list.rows });
  if (!list.rows) return <TracesExplorer.ListSkeleton />;
  return <TracesExplorer.List usage={usage} footer={<ListFooter />} />;
}

function ListFooter() {
  const { list } = useStudioInputs();
  if (list.isFetchingNextPage) return <TracesExplorer.LoadingMore />;
  // A failed page waits for the reader's retry, instead of asking again on every scroll.
  if (list.hasNextPage && !list.error) return <TracesExplorer.LoadMore onLoadMore={list.fetchNextPage} />;
  return null;
}

export type StudioPanelProps = {
  /** The host's own span view in place of the explorer's span tree. */
  spans?: ReactNode;
  /** Offers "Add to dataset" with the dataset dialog. Defaults to on. */
  withDatasetDialog?: boolean;
};

/**
 * `TracesExplorer.Panel` composed the way Studio composes it, each slot loading what it draws through the
 * Mastra client and picking its skeleton, error or part.
 */
export function StudioPanel({ spans: ownSpans, withDatasetDialog = true }: StudioPanelProps) {
  const { selection, capabilities, features, columns, metricsSupport, traceHref, list } = useStudioInputs();
  const support = resolveTracesSupport(capabilities, features);
  const { usageEnabled } = resolveTraceUsageColumns(columns, metricsSupport, support);
  const trace = useTraceOrBranchSpans({ traceId: selection.traceId ?? null, listMode: 'traces', anchorSpanId: null });
  const usage = useOpenTraceUsage({
    traceId: selection.traceId,
    listedTraceIds: (list.rows ?? []).map(row => row.traceId),
    enabled: usageEnabled && !!list.rows,
  });
  const studioNavigation = useStudioTraceNavigation();
  const { navigate } = useLinkComponent();
  const navigation = {
    ...studioNavigation,
    onOpenTrace: traceHref ? (id: string) => navigate(traceHref(id)) : undefined,
  };
  const isLoading = trace.isLoading;

  return (
    <TracesExplorer.Panel spans={trace.spans} anchorSpanId={trace.anchorSpanId} navigation={navigation}>
      <TracesExplorer.PanelFrame
        header={
          <TracePanel.Header
            navigation={<TracesExplorer.PanelNavigation />}
            title={<TracePanel.TraceId />}
            actions={
              <>
                <TracePanel.ScoreButton />
                {withDatasetDialog && <TracesExplorer.DatasetButton />}
                <TracePanel.OpenPageButton />
                <StudioDownloadButton />
                <TracePanel.CloseButton />
              </>
            }
          />
        }
        summary={
          isLoading ? (
            <TracePanel.SummarySkeleton />
          ) : (
            <TracePanel.Summary
              entity={<TracePanel.Entity />}
              status={<TracePanel.Status />}
              stats={<TracePanel.Stats usage={usage} />}
            />
          )
        }
        body={
          <TracePanel.Body
            side={isLoading ? <TracePanel.SideSkeleton /> : <StudioSide withFeedback={support.withFeedback} />}
            main={
              <TracePanel.Main
                toolbar={
                  <TracePanel.SpansToolbar search={<TracePanel.Search />} actions={<TracePanel.SpanViewSwitch />} />
                }
                notices={<TracePanel.RootError />}
                spans={ownSpans ?? (isLoading ? <TracePanel.SpansSkeleton /> : <StudioSpans />)}
              />
            }
            span={<StudioSpanDetail />}
          />
        }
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

function StudioSpans() {
  return <TracesExplorer.Spans traceSpans={useFullTrace().data?.spans} />;
}

function StudioMessages() {
  const { highlightSpans } = useTracesSelection();
  const { data, error } = useFullTrace();
  if (error) return <TracePanel.MessagesError error={error} />;
  if (!data) return <TracePanel.MessagesSkeleton />;
  return <TracePanel.Messages spans={data.spans} onHighlightSpans={highlightSpans} />;
}

function StudioSide({ withFeedback }: { withFeedback: boolean }) {
  const { traceId, rootSpan, anchorSpanId } = useTracePanel();
  const { selectScore } = useTracesSelection();
  const threadId = getTraceThreadId(rootSpan, anchorSpanId);
  const threadHasOtherTraces = useThreadHasOtherTraces({ threadId, queryOptions: { enabled: !!threadId } });
  const feedback = useTraceFeedback({ traceId, queryOptions: { enabled: withFeedback && !!traceId } });
  return (
    <TracePanel.Side
      messages={threadId && <StudioMessages />}
      feedback={withFeedback && <StudioFeedback />}
      feedbackCount={withFeedback ? feedback.data?.pagination?.total : undefined}
      scores={rootSpan && <TraceScoresList traceId={traceId} spanId={rootSpan.spanId} onScoreSelect={selectScore} />}
      actions={threadHasOtherTraces && <TracesExplorer.OpenFullThreadButton />}
    />
  );
}

function StudioFeedback() {
  const { traceId } = useTracePanel();
  const { feedbackOptions } = useTracesConfig();
  const feedback = useTraceFeedback({ traceId, queryOptions: { enabled: !!traceId } });
  const create = useCreateFeedback({
    traceId,
    contextMode: feedbackOptions?.contextMode,
    feedbackUserId: feedbackOptions?.feedbackUserId,
  });
  if (feedback.error) return <FeedbackThreadError />;
  if (!feedback.data) return <FeedbackThreadSkeleton />;
  return <FeedbackThread feedbackData={feedback.data} onSubmit={text => create.mutateAsync({ text })} />;
}

function StudioSpanDetail() {
  const { traceId, selectedSpanId } = useTracePanel();
  const detail = useSpanDetail({
    traceId,
    spanId: selectedSpanId,
    queryOptions: { enabled: !!traceId && !!selectedSpanId },
  });
  return (
    <TracePanel.SpanDetail
      span={detail.data?.span}
      fallback={detail.isLoading ? <SpanDataPanelSkeleton /> : <SpanDataPanelNotFound />}
      traceSpans={useFullTrace().data?.spans}
    />
  );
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
  if (scorers.error) return <TracePanel.ScorerPickerError />;
  if (!scorers.data) return <TracePanel.ScorerPickerSkeleton />;
  return <TracePanel.ScorerPicker scorers={scorers.data} onTriggerScorer={triggerScorer.mutateAsync} />;
}

function StudioDownloadButton() {
  const { download } = useDownloadTraceJson();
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
      renderDatasetDialog={dialog => <ScoreAsItemDialog {...dialog} />}
    />
  );
}

/** Studio's dataset dialog: the trace loads once the dialog is asked for, which opens once it has. */
function StudioDatasetDialog() {
  const { datasetDialog } = useTracesExplorerPanel();
  const { isOpen, traceId, rootSpanId, onClose } = datasetDialog;
  const data = useTraceAsItemData({ traceId, rootSpanId, enabled: isOpen });
  return (
    <TraceDatasetItemDialog
      rootSpan={data.rootSpan}
      trajectory={data.trajectory}
      traceId={traceId}
      isOpen={isOpen && !data.isLoading}
      onClose={onClose}
    />
  );
}
