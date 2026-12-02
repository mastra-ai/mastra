---
'@mastra/playground-ui': minor
---

The datasets and experiments components no longer fetch data, and none of them takes an `isLoading` or `error` prop. Your app loads the records and passes them in. The component that calls the data hook picks what shows: the part's `…Skeleton` while it loads, its `…Error` when it failed, then the part with the records. Actions (create, save, delete, import, tag, request review) are callbacks that return a promise: the component shows its own pending and failure state.

**Datasets**

- `DatasetsList` is a compound: `DatasetsList` (takes `datasets`, `sort`, `onSortChange`), `Header`, `Rows` (takes a `summary` slot: `ExperimentsSummary`, `ExperimentsSummarySkeleton` or `ExperimentsSummaryError`), and the footer you pick (`NoMatch`, `NextPage`, `LoadingMore`). Narrow the rows with `filterDatasets` and `filterByExperiments`. `DatasetsPageLayout` places the page's slots and `DatasetsPageError` explains a failed load. `DatasetsToolbar` takes `filters`, `onFiltersChange`, `tagOptions` and `targetFields`. `CreateDatasetDialog` takes `onCreate`.
- The dataset page is `DatasetPageLayout` (`title`, `breadcrumbs`, `headerActions`, `itemPanel`), `DatasetPageError`, `DatasetHeaderActions` and the `DatasetBreadcrumbs` compound. `DatasetItemsView` and `DatasetItemsList` are replaced by the `DatasetItems` compound inside `DatasetItemsLayout` (`List`, `SelectionMenu`, `Toolbar`, `Search`, `OldVersionNotice`, `NewItemMenu`, `Empty`, `ListSkeleton`, `Error`, `NoMatch`, `NextPage`, `LoadingMore`, `LoadMoreError`). When the next page fails, keep the loaded rows and render `DatasetItems.LoadMoreError` (with `onRetry`) under them instead of `Error`. The selection menu deletes every checked item, including those the search hides.
- `DatasetItemPanel` is a compound (`Item`, `Loading`, `NotFound`). `EditModeContent` is replaced by `DatasetItemEditForm` (`item`, `onSave`, `onDone`). `EditDatasetForm` takes `dataset`, `onSave` and its `Scorers` / `Schemas` parts (with their skeletons). The versions and item versions pages have their own layouts.
- `DatasetCombobox`, `DatasetVersions`, `DatasetCompareVersionToolbar`, `DatasetCompareVersionsList`, `ScorerSelector`, `DatasetTagsEditor` and `AddItemsToDatasetDialog` take their records, with a `…Skeleton` (and `…Error` where it applies) for the host to render meanwhile. `useAllDatasetVersions` loads every version page for them.
- The dialogs take promise actions: `CreateDatasetDialog`, `DuplicateDatasetDialog`, `DeleteDatasetDialog`, `DatasetSchemaDialog`, CSV and JSON import, `CreateDatasetFromItemsDialog`, `AddDatasetItemDialog` (takes the `target` and a `picker` slot) and `SaveAsDatasetItemDialog` (picks among the datasets you pass). Both offer `DatasetPicker`, `DatasetPickerSkeleton` and `DatasetPickerError` (with `onRetry`, and "Create dataset" when you offer it) for their picker slot.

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
- `ExperimentResultsList` and `ExperimentResultsSection` take the paging footer as children (`ExperimentResultsList.NextPage`, `LoadingMore`) and a `usage` cell slot (`ExperimentResultsList.Usage` or `UsageSkeleton`); render `ExperimentResultsList.Skeleton` or `ExperimentResultsSectionSkeleton` until the first page arrives. `ExperimentResultsBulkActions` takes `onRequestReview` and `onAddTag` as promises instead of `isRequestingReview` / `isTagging`.
- `ExperimentItemPanelProvider` takes no `isLoadingResults` or `hasNextPage`: pass the panel's `fallback` instead. `ExperimentResultPanel` and `ExperimentResultDetail` take a `usageFallback` (`ExperimentResultPanelUsageSkeleton`) instead of `isUsageLoading`.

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
