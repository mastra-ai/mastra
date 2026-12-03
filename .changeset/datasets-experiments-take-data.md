---
'@mastra/playground-ui': minor
---

The datasets and experiments components no longer fetch data, and none of them takes an `isLoading` or `error` prop. Your app loads the records and passes them in. The component that calls the data hook picks what shows: the part's `…Skeleton` while it loads, its `…Error` when it failed, then the part with the records. Actions (create, save, delete, import, tag, request review) are callbacks that return a promise: the component shows its own pending and failure state.

**Datasets**

- `DatasetsList` is a compound: `DatasetsList` (takes `datasets`, `sort`, `onSortChange`), `Header`, `Rows` (takes a `summary` slot: `ExperimentsSummary`, `ExperimentsSummarySkeleton` or `ExperimentsSummaryError`), and the footer you pick (`NoMatch`, `NextPage`, `LoadingMore`). Narrow the rows with `filterDatasets` and `filterByExperiments`. `DatasetsPageLayout` places the page's slots and `DatasetsPageError` explains a failed load. `DatasetsToolbar` takes `filters`, `onFiltersChange`, `tagOptions` and `targetFields`. `CreateDatasetDialog` takes `onCreate`.
- The dataset page is `DatasetPageLayout` (`title`, `breadcrumbs`, `headerActions`, `itemPanel`), `DatasetPageError`, `DatasetHeaderActions` and the `DatasetBreadcrumbs` compound. `DatasetItemsView` and `DatasetItemsList` are replaced by the `DatasetItems` compound inside `DatasetItemsLayout` (`List`, `SelectionMenu`, `Toolbar`, `Search`, `OldVersionNotice`, `NewItemMenu`, `Empty`, `ListSkeleton`, `Error`, `NoMatch`, `NextPage`, `LoadingMore`, `LoadMoreError`). When the next page fails, keep the loaded rows and render `DatasetItems.LoadMoreError` (with `onRetry`) under them instead of `Error`. The selection menu deletes every checked item, including those the search hides.
- `DatasetItemPanel` is a compound (`Item`, `Loading`, `Error`, `NotFound`): render `Error` (with `onRetry`) when the request failed and `NotFound` only when the item is missing. `EditModeContent` is replaced by `DatasetItemEditForm` (`item`, `onSave`, `onDone`). `EditDatasetForm` takes `dataset`, `onSave` and its `Scorers` / `Schemas` parts, each with a skeleton and an error part (`ScorersError`, `SchemasError`, with `onRetry`). The versions and item versions pages have their own layouts.
- `DatasetCombobox`, `DatasetVersions`, `DatasetCompareVersionToolbar`, `DatasetCompareVersionsList`, `ScorerSelector`, `DatasetTagsEditor` and `AddItemsToDatasetDialog` take their records, with a `…Skeleton` for the host to render meanwhile and an `…Error` when the load failed (`DatasetCompareVersionToolbarError`, `ScorerSelectorError` and `AddItemsToDatasetDialogError` take `onRetry`). `useAllDatasetVersions` loads every version page for them, stops at a page that fails, and returns `refetch` to try again.
- The dialogs take promise actions: `CreateDatasetDialog`, `DeleteDatasetDialog`, `DatasetSchemaDialog`, CSV and JSON import, `AddDatasetItemDialog` (takes the `target` and a `picker` slot) and `SaveAsDatasetItemDialog` (picks among the datasets you pass). Both offer `DatasetPicker`, `DatasetPickerSkeleton` and `DatasetPickerError` (with `onRetry`, and "Create dataset" when you offer it) for their picker slot.
- The copy dialogs take one action that reports its progress: `DuplicateDatasetDialog` takes `onDuplicate` (instead of `onListItems`, `onCreateDataset` and `onAddItem`), `CreateDatasetFromItemsDialog` takes `onCreate` and `itemCount`, and `AddItemsToDatasetDialog` takes `onAdd` and `itemCount`. `useDatasetItemsCopy()` gives you `duplicate`, `createFromItems` and `copyItems` to pass to them; every copy now keeps the item's expected trajectory, tool mocks and request context (see `copyOfItem`).
- `DatasetItemFields` (`Input`, `GroundTruth`, `Trajectory`, `ToolMocks`, `RequestContext`, `Metadata`) are the JSON fields the add, save-as and edit forms share, with the `parse…Field` helpers and `parseFieldErrors` for the API's schema errors. All three forms now show those errors under the field they are about; `SaveAsDatasetItemDialog` used to only toast them. They clear as soon as the item changes, including when `AddDatasetItemDialog` switches the request context or the expected trajectory on or off, or edits its steps.
- The JSON import dialog starts over each time it opens, including when the host closes it.

```tsx
// Before
<DatasetsList datasets={datasets} isLoading={isLoading} search={search} experiments={experiments} />;

// After
if (datasets.isLoading) return <DatasetsList.Skeleton />;

<DatasetsList datasets={filterDatasets(datasets.data, filters)} sort={sort} onSortChange={onSortChange}>
  <DatasetsList.Header />
  <DatasetsList.Rows summary={dataset => <ExperimentsCell dataset={dataset} />} />
  {datasets.isFetchingNextPage && <DatasetsList.LoadingMore />}
</DatasetsList>;
```

**Experiments**

- `ExperimentsList` is a compound: `ExperimentsList` (takes `experiments`, `showUsage`, `sort`, `onSortChange`, `selection`), `Header`, `Rows`, and the footer you pick (`NoMatch`, `NextPage`, `LoadingMore`). Narrow and order the experiments with `filterExperiments` and `newestFirst`. `Rows` takes `datasetNames`, `targetRegistries`, `onDeleteExperiment`, and `usage` and `review` cell slots: `Usage`, `UsageSkeleton`, `UsageError`, `Review`, `ReviewSkeleton`, `ReviewError`. The `isLoading`, `search`, `statusFilter`, `datasetFilter`, `datasets`, `metricsByExperiment`, `reviewByExperiment` and paging props are gone. `ExperimentsPageLayout` and `ExperimentsPageError` frame the page.
- `ExperimentsComparison` is a compound: the root takes `experimentIds`, `experimentsById`, `rows` (from `buildComparisonRows`), `itemPanel` and `tracePanel`; then `Titles`, `Summary` (or `SummarySkeleton`) and `Rows`, whose `side` slot renders `SideCell` (or `SideCellSkeleton`). Render `Skeleton`, `Error` or `Empty` in its place while the comparison loads, fails or is empty. `ComparisonSideCell` takes no `isLoading`. `ComparisonItemPanel` is removed: render a `DatasetItemPanel` in `itemPanel`.
- `ExperimentKpis` is a compound: place `Cost`, `RunDuration`, `Tokens` and `AvgScore` cards, or their `…Skeleton`, as each record arrives.
- `ExperimentPageLayout` takes `breadcrumbs`, `headerActions` and `children`. `ExperimentBreadcrumbs` takes a loaded `experiment`; render `ExperimentBreadcrumbsSkeleton` otherwise. `ExperimentPageError` and `ExperimentNotFound` explain a failed or missing experiment.
- `ExperimentResultsList` is a compound over the columns you compose: build them with `itemIdColumn`, `statusColumn`, `inputColumn`, `outputAndErrorColumns`, `tagsColumn`, `scoresColumn`, `durationColumn`, `costColumn`, `tokensColumn` and `scorerColumns` (each column is `{ key, width, header, cell }`), then render `Header`, `Rows` (`onResultClick`, `featuredResultId`) or `Empty`, and your paging footer (`NextPage`, `LoadingMore`). Render `Error` (with `onRetry`) in the list's place when the first page fails, so a failed load never reads as a run without results. The cost and tokens columns draw `CostCell`/`TokensCell`, or `UsageCellSkeleton` while the usage loads. The `columns: {name,label,size}[]` config, `scoresByItemId`/`scorerIds` and `ExperimentResultsSection` are gone. `ExperimentResultsBulkActions` takes `onRequestReview` and `onAddTag` as promises instead of `isRequestingReview` / `isTagging`.
- `ExperimentResultPanel` is a compound each host composes: `Header` with `RequestReview`, `MarkReviewed` and `Actions` (`ExperimentLink`, `TraceButton`, `Nav`), then `Content` (or `FeedbackTabs` around it) with `Metrics` (`Usage` or `UsageSkeleton`, `Details`, `Tags`, `Scores`) and `Payloads`. `ExperimentResultDetail` keeps the score and trace stack and hands its controls (`featuredScoreId`, `onScoreClick`, `showTrace`) to the panel you render as its children. `ExperimentItemPanel` is removed: compose the panel from `useExperimentItemPanel()`. `ExperimentItemPanelProvider` takes no `isLoadingResults` or `hasNextPage`: render the panel's `fallback` instead.

```tsx
// Before
<ExperimentsList experiments={experiments} isLoading={isLoading} search={search} metricsByExperiment={metrics} />;

// After
if (experiments.isLoading) return <ExperimentsList.Skeleton showUsage={supportsMetrics} />;

const shown = filterExperiments(newestFirst(experiments.data), filters, datasetNames);
<ExperimentsList experiments={shown} showUsage={supportsMetrics} selection={selection}>
  <ExperimentsList.Header />
  <ExperimentsList.Rows
    datasetNames={datasetNames}
    usage={experiment => <UsageCells experiment={experiment} />} // `Usage`, `UsageSkeleton` or `UsageError`
  />
  {shown.length === 0 && !experiments.hasNextPage && <ExperimentsList.NoMatch />}
</ExperimentsList>;
```
