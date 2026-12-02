---
'@mastra/playground-ui': minor
---

The traces, spans and observability components no longer fetch data, and none of them takes an `isLoading` or `error` prop. Your app loads the records (Studio uses the hooks in each domain's `hooks` folder) and passes them in. While a part's records load, render its `…Skeleton`. When they fail, render its `…Error`. This lets any app feed these components from its own transport and choose what shows at each step.

**Lists and explorers**

- `TracesExplorer` takes the capabilities response itself as `capabilities` (render `TracesPageSkeleton` until it arrives), `rows` instead of `traces`, and `metricsSupport={{ supported }}`. `TracesExplorer.Body` takes a `fallback` (such as `TracesExplorer.ListError`) and the list slot as children. `TracesExplorer.List` takes `usage`, a paging `footer` and `errorDetails`. `TracesExplorer.Histogram` takes `data` only. New parts: `Skeleton`, `ListSkeleton`, `ListError`, `LoadMore`, `LoadingMore`, `HistogramSkeleton` and `HistogramError`.
- `TracesExplorer.Panel` is a compound you build from `PanelFrame`, `PanelNavigation`, `OpenFullThreadButton`, `DatasetButton` and `ScoreDrawer`. `useTracesExplorerPanel()` returns the thread drawer and dataset dialog state for your own parts.
- `SpansExplorerBody` is replaced by the `SpansExplorer` compound (`Body`, `FilterBar`, `ColumnsMenu`, `Histogram`, `List`, plus their skeleton and error parts). `SpansFilterBar` takes `fields` from `useSpansFilterBarFields`.
- `ColumnsMenu` takes `support` from `useColumnsMenuSupport`; render `ColumnsMenuSkeleton` until it resolves.
- `TracesListView` takes `footer` and `errorDetails`, and exports `TracesListViewSkeleton`, `TracesListLoadMore` and `TracesListLoadingMore`. `TraceErrorDetails` takes the loaded `span`. Use `TraceErrorDetailsError` when that span fails to load.

```tsx
// Before
<TracesExplorer capabilities={{ data, isLoading }} traces={traces} discovery={discovery} {...state}>
  <TracesExplorer.Body toolbar={toolbar} chart={<TracesExplorer.Histogram data={histogram} />}>
    <TracesExplorer.List usage={usage} />
  </TracesExplorer.Body>
</TracesExplorer>

// After
if (!capabilities) return <TracesPageSkeleton />;

<TracesExplorer capabilities={capabilities} rows={list.rows} discovery={discovery} {...state}>
  <TracesExplorer.Body
    toolbar={toolbar}
    chart={histogram.data ? <TracesExplorer.Histogram data={histogram.data} /> : <TracesExplorer.HistogramSkeleton />}
    fallback={list.error && <TracesExplorer.ListError error={list.error} />}
  >
    {list.rows ? <TracesExplorer.List usage={usage} footer={footer} /> : <TracesExplorer.ListSkeleton />}
  </TracesExplorer.Body>
</TracesExplorer>
```

**Trace, span and thread details**

- `TracePanel` takes no `isLoading`. Render `SummarySkeleton`, `SideSkeleton`, `SpansSkeleton` and `MessagesSkeleton` (or `MessagesError`) in its slots instead. `TracePanel.DownloadButton` takes `onDownload`, which returns a promise. `TracePanel.ScoreDialog` frames a `TracePanel.ScorerPicker` (or `ScorerPickerSkeleton`, or `ScorerPickerError`).
- `SpanDataPanel` and `SpanDataPanelView` take a `fallback` instead of `isLoading`. Use `SpanDataPanelSkeleton`, `SpanDataPanelError` or `SpanDataPanelNotFound`.
- `ThreadTrace.Loading` is now `ThreadTrace.Skeleton`. New parts: `ThreadTrace.SpansSkeleton`, `TurnMessagesSkeleton` and `TurnMessagesError`. `ThreadTrace.SpanDetail` takes a `fallback`.
- `TraceSpanTree` and `TraceSpanTimeline` take no `isLoading`.
- `FeedbackThread` takes the loaded `feedbackData`. `onSubmit`, `onDelete` and `onMarkReviewed` return promises, and the thread shows its own pending and failure states. Use `FeedbackThreadSkeleton` and `FeedbackThreadError` around it.

**Observability pages**

- `ObservabilityPageLayout` takes `breadcrumbs` as a node and a `viewSwitch` slot: a `TracesSpansSwitch`, a `TracesSpansSwitchSkeleton`, or nothing.
- `ObservabilityCapabilityGate` takes no `isLoading`. Render `ObservabilityCapabilityGateSkeleton` while the capabilities load.
- `ObservabilityHistogram` takes the loaded `buckets`, with `ObservabilityHistogramSkeleton` and `ObservabilityHistogramError`. `ObservabilityListBody` takes a `fallback`.
- `ObservabilitySavedViews` takes `views` from `useObservabilitySavedViews`. `TraceDatasetItemDialog` takes no `isLoading`: open it once its trace has loaded.

**Removed**

`TraceSpanPanel`, `TraceSpanPanelView`, `TraceAsItemDialog` and `useOpenTraceQuery` are removed (use `useOpenTraceUsage` for the open trace's usage). Studio's own compositions, which loaded data through the Mastra client, now live in Studio: `TraceThreadPanel`, `ThreadViewByTrace`, `TraceFeedbackTab`, `SpanFeedbackTab`, `SpanDetailPanel` and the live tool-call parts. Compose the parts above with your own data instead.
