---
'@mastra/playground-ui': minor
---

The traces, spans, threads and observability components no longer fetch data, and none of them takes an `isLoading` or `error` prop. Your app loads the records and passes them in. The component that calls the data hook picks what shows: the part's `…Skeleton` while it loads, its `…Error` when it failed, then the part with the records. This lets any app feed these components from its own transport.

The data hooks in each domain's `hooks` folder return `isLoading` and `error` next to `data`. A missing `data` no longer means "still loading": `useTracesHistogramQuery`, `useSpansHistogramQuery`, `useTracesDiscoveryQuery`, `useColumnsMenuSupport` and the new `useTracesCapabilities` return `{ data, isLoading }`, and `useTracesListQuery` adds `isLoading`. `useTracesCapabilities` keeps the capabilities the server reported when a refresh fails. When the server refuses the request (a 4xx, such as a server older than the endpoint), it falls back to `LEGACY_OBSERVABILITY_CAPABILITIES`, so its traces still list. Any other failure falls back to `ASSUMED_OBSERVABILITY_CAPABILITIES`. While a new filter loads over the same window, `useTracesHistogramQuery` and `useSpansHistogramQuery` keep the previous counts and report `isUpdating`: wrap the chart in `TracesExplorer.HistogramUpdating` (or `SpansExplorer.HistogramUpdating`) to dim it. A new window reports `isLoading` until its own counts arrive, instead of drawing the previous counts on its axis.

**Lists and explorers**

- `TracesExplorer` takes the capabilities response itself as `capabilities` (render `TracesPageSkeleton` until it arrives), `rows` instead of `traces`, and `metricsSupport={{ supported }}`. `TracesExplorer.Body` takes a `fallback` (such as `TracesExplorer.ListError`) and the list slot as children. `TracesExplorer.List` is composed from parts that read the explorer's state: `ListHeader` (sort and column filters), `ListEmpty`, `ListRows` (takes `usage` and `errorDetails`), then your paging footer as a child. `TracesExplorer.Histogram` takes `data` only. New parts: `Skeleton`, `ListSkeleton`, `ListError` (with an optional `onRetry`), `LoadMore`, `LoadingMore`, `HistogramSkeleton`, `HistogramError` and `HistogramUpdating`.
- `TracesExplorer.Panel` is a compound you build from `PanelFrame`, `PanelNavigation`, `OpenFullThreadButton`, `DatasetButton` and `ScoreDrawer`. `useTracesExplorerPanel()` returns the thread drawer and dataset dialog state for your own parts.
- `SpansExplorerBody` is replaced by the `SpansExplorer` compound (`Body`, `FilterBar`, `ColumnsMenu`, `Histogram`, and `List` composed from `ListHeader`, `ListEmpty` and `ListRows`, plus their skeleton and error parts). `SpansFilterBar` takes `fields` from `useSpansFilterBarFields`, and `timeRangeDisabled` to hold the time range while the first page loads.
- `ThreadsExplorerBody` is replaced by the `ThreadsExplorer` compound (`Body`, `FilterBar`, `ColumnsMenu`, and `List` composed from `ListHeader`, `ListEmpty` and `ListRows`, plus `ListSkeleton`, `ListError`, `LoadMore` and `LoadingMore`). Load the threads with `useThreadsListSource` for `useThreadsListRequest(…).query`, and show the open thread in your own drawer. `ThreadsFilterBar` takes `fields` from `useThreadsFilterBarFields`, and `timeRangeDisabled` instead of `disabled`.
- `ColumnsMenu` takes `support` from `useColumnsMenuSupport`; render `ColumnsMenuSkeleton` until it resolves. `TraceColumnsMenu` is a compound over the whole selection (`value`, `onChange`) built from `Standard`, `Usage`, `Custom`, `Metadata`, `Reset` and a `MetadataDialog` slot, instead of six callbacks.
- When the next page fails, keep the loaded rows: render `TracesExplorer.LoadMoreError` (or `SpansExplorer.LoadMoreError`, `ThreadsExplorer.LoadMoreError`, `TracesList.LoadMoreError`) under them, with `onRetry` asking for the page again, instead of `ListError`. `useTracesListQuery` returns `isFetchNextPageError` to tell the two apart.
- `TracesListView` is replaced by the `TracesList` compound. A column is defined once as `{ key, width, header, cell }`, and the header and the rows both read the same list: build it with `traceListColumns(preferences)`, `spanListColumns` or `threadListColumns`, and add or replace columns in the array. The root takes `rows`, `columns` and `listId`; `TracesList.Header` takes the sort and the custom-column filter; `TracesList.Rows` takes `onRowClick`, `isFeatured`, `usage` and `errorDetails`; `TracesList.Empty` takes its `message`; `Skeleton` (with an optional `header`, e.g. the explorer's sortable one), `LoadMore` and `LoadingMore` complete it. The `outcomeColumn`, `resource`, `isBranchesMode`, `featuredSpanId` and `recentlyAddedKeys` props are gone, as are `buildTraceListColumns` and `buildTraceListColumnKeys`.

```tsx
// Before
<TracesExplorer capabilities={{ data, isLoading }} traces={traces} discovery={discovery} {...state}>
  <TracesExplorer.Body toolbar={toolbar} chart={<TracesExplorer.Histogram data={histogram} />}>
    <TracesExplorer.List usage={usage} />
  </TracesExplorer.Body>
</TracesExplorer>;

// After: the page calls the data hooks and picks each state
const capabilities = useTracesCapabilities();
const list = useTracesListQuery({ filters, sort, columns, capabilities: capabilities.data });
if (capabilities.isLoading) return <TracesPageSkeleton />;

const tracesList = (
  <TracesExplorer.List>
    <TracesExplorer.ListHeader />
    <TracesExplorer.ListEmpty />
    <TracesExplorer.ListRows usage={usage} />
    {footer}
  </TracesExplorer.List>
);

<TracesExplorer capabilities={capabilities.data} rows={list.rows} {...state}>
  <TracesExplorer.Body
    toolbar={toolbar}
    chart={<TracesChart />}
    fallback={list.error && <TracesExplorer.ListError error={list.error} onRetry={list.refetch} />}
  >
    {list.isLoading ? <TracesExplorer.ListSkeleton /> : tracesList}
  </TracesExplorer.Body>
</TracesExplorer>;

// The chart calls its own data hook, so it picks its own state
function TracesChart() {
  const { data, isLoading, isUpdating, error } = useTracesHistogramQuery({ filters, capabilities });
  if (isLoading) return <TracesExplorer.HistogramSkeleton />;
  if (error) return <TracesExplorer.HistogramError />;
  if (!data) return null;
  const chart = <TracesExplorer.Histogram data={data} />;
  if (isUpdating) return <TracesExplorer.HistogramUpdating>{chart}</TracesExplorer.HistogramUpdating>;
  return chart;
}
```

**Trace, span and thread details**

- `TracePanel` takes no `isLoading`. Render `SummarySkeleton`, `SideSkeleton`, `SpansSkeleton` (or the new `SpansError`) and `MessagesSkeleton` (or `MessagesError`) in its slots instead. `TracePanel.DownloadButton` takes `onDownload`, which returns a promise. `TracePanel.ScoreDialog` frames a `TracePanel.ScorerPicker` (or `ScorerPickerSkeleton`, or `ScorerPickerError`).
- `TracePanel.Side` takes its views as children: `<TracePanel.SideView value="messages">` (or `feedback`, `scores`, with an optional `count`) around the view's content, in the order the tabs should show. The `messages`, `feedback`, `feedbackCount`, `scores` and `scoresCount` props are gone.
- `SpanDataPanel` takes a `fallback` instead of `isLoading`. Use `SpanDataPanelSkeleton`, `SpanDataPanelError` or `SpanDataPanelNotFound`. Render the same part in each state (`<TracePanel.SpanDetail fallback={<SpanDataPanelSkeleton />}>` while loading) so the column and its open tab stay mounted.
- `SpanDataPanel` takes its tabs as children: `<SpanDataPanel.Tab value="details">` (or `input`, `output`, `feedback`, with an optional `count`) around the tab's content, in the order they should show. The `details`, `input`, `output`, `feedback` and `feedbackCount` props are gone. `TracePanel.SpanDetail` and `ThreadTrace.SpanDetail` are a `SpanDataPanel` on the selected span, with its name and close button, and take the same tabs as children plus `span`, `fallback` and `className`. `SpanDataPanelView` is removed: compose the parts instead.

```tsx
<TracePanel.SpanDetail span={record} fallback={<SpanRecordState />}>
  <SpanDataPanel.Tab value="details">
    <SpanDataPanel.Details />
  </SpanDataPanel.Tab>
  <SpanDataPanel.Tab value="output">
    <SpanDataPanel.Output traceSpans={trace.spans} />
  </SpanDataPanel.Tab>
  <SpanDataPanel.Tab value="feedback" count={feedback.pagination.total}>
    <SpanFeedback />
  </SpanDataPanel.Tab>
</TracePanel.SpanDetail>
```

- `ThreadTrace.Loading` is now `ThreadTrace.Skeleton`. New parts: `ThreadTrace.SpansSkeleton`, `TurnMessagesSkeleton`, `TurnMessagesError` and `OlderTurnsError` (put it before the rows when an older page failed; its "Try again" calls `onRetry`). `ThreadTrace.SpanDetail` takes a `fallback`.
- `TracePanel.Spans`, `ThreadTrace.Spans` and `useExpandedSpanIds` keep the rows the reader collapsed when the spans refresh or more arrive; spans that arrive later start open. A new search in `TracePanel.Spans` opens every row again, so a match is never hidden under a collapsed one.
- `TraceSpanTree` and `TraceSpanTimeline` take no `isLoading`.
- `FeedbackThread` is a compound. The root lays out its parts, and `FeedbackThread.Composer` holds the draft and takes `onSubmit` (a promise; text typed while a comment sends is kept). Under the composer, put `FeedbackThread.ListSkeleton` while the page loads, `FeedbackThread.ListError` (with `onRetry`) when it failed, then `FeedbackThread.Items` (`items`, `onDelete`, `onMarkReviewed`) and a `TablePagination` from `@mastra/playground-ui/components/Table` (`page`, `hasMore`, `onPageChange`). Each row tracks its own review and deletion, and says on the row when marking it reviewed failed. The composer and its draft stay mounted whichever list part shows, so key the thread by the trace or span it is about. `FeedbackThread.List`, `FeedbackThreadSkeleton` and `FeedbackThreadError` are removed.

**Observability pages**

- `ObservabilityPageLayout` takes `breadcrumbs` as a node and a `viewSwitch` slot: a `TracesSpansSwitch`, a `TracesSpansSwitchSkeleton`, or nothing.
- `ObservabilityCapabilityGate` takes no `isLoading`. Render `ObservabilityCapabilityGateSkeleton` while the capabilities load, and the new `ObservabilityCapabilityGateError` (with `onRetry`) when the request fails. Read that failure (`error`, `refetch`) from `useObservabilityCapabilities`: `useTracesCapabilities` never reports it, since it falls back to legacy capabilities.
- `ObservabilityHistogram` takes the loaded `buckets`, with `ObservabilityHistogramSkeleton` and `ObservabilityHistogramError`. `ObservabilityListBody` takes a `fallback`.
- `ObservabilitySavedViews` takes `views` from `useObservabilitySavedViews`. `TraceDatasetItemDialog` takes no `isLoading`: open it once its trace has loaded.

**Removed**

`TraceSpanPanel`, `TraceSpanPanelView`, `TraceAsItemDialog` and `useOpenTraceQuery` are removed (use `useOpenTraceUsage` for the open trace's usage). Studio's own compositions, which loaded data through the Mastra client, now live in Studio: `TraceThreadPanel`, `ThreadViewByTrace`, `TraceFeedbackTab`, `SpanFeedbackTab`, `SpanDetailPanel` and the live tool-call parts. Compose the parts above with your own data instead.
