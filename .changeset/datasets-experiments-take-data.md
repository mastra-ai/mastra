---
'@mastra/playground-ui': minor
---

The datasets and experiments components no longer fetch data, and none of them takes an `isLoading` or `error` prop. Your app loads the records and passes them in. The component that calls the data hook picks what shows: the part's `…Skeleton` while it loads, its `…Error` when it failed, then the part with the records. Actions (create, save, delete, import, tag, request review) are callbacks that return a promise: the component shows its own pending and failure state.

**Datasets**

- `DatasetsList` is a compound: `DatasetsList` (takes `datasets`, `sort`, `onSortChange`), `Header`, `Rows` (takes a `summary` slot: `ExperimentsSummary`, `ExperimentsSummarySkeleton` or `ExperimentsSummaryError`), and the footer you pick (`NoMatch`, `NextPage`, `LoadingMore`). Narrow the rows with `filterDatasets` and `filterByExperiments`. `DatasetsPageLayout` places the page's slots and `DatasetsPageError` explains a failed load (with "Try again" when you pass `onRetry`). Wait for every experiment before filtering or counting by experiments, so a dataset whose experiments are on a later page never shows as without experiments. `DatasetsToolbar` takes `filters`, `onFiltersChange`, `tagOptions` and `targetFields`. `CreateDatasetDialog` takes `onCreate`.
- The dataset page is `DatasetPageLayout` (`title`, `breadcrumbs`, `headerActions`, `itemPanel`), `DatasetPageError`, `DatasetHeaderActions` and the `DatasetBreadcrumbs` compound. `DatasetItemsView` and `DatasetItemsList` are replaced by the `DatasetItems` compound inside `DatasetItemsLayout` (`List`, `SelectionMenu`, `Toolbar`, `Search`, `OldVersionNotice`, `NewItemMenu`, `Empty`, `ListSkeleton`, `Error`, `NoMatch`, `NextPage`, `LoadingMore`, `LoadMoreError`). When the next page fails, keep the loaded rows and render `DatasetItems.LoadMoreError` (with `onRetry`) under them instead of `Error`. The selection menu's actions (export, create a dataset, copy, delete) act on every checked item, including those the search hides.
- `DatasetItemPanel` is a compound (`Item`, `Loading`, `Error`, `NotFound`): render `Error` (with `onRetry`) when the request failed and `NotFound` only when the item is missing. `EditModeContent` is replaced by `DatasetItemEditForm` (`item`, `onSave`, `onDone`). `EditDatasetForm` takes `dataset`, `onSave` and its `Scorers` / `Schemas` parts, each with a skeleton and an error part (`ScorersError`, `SchemasError`, with `onRetry`). `SchemaConfigSection` calls `onChange` with an updater (`schemas => next`), so a workflow schema that loads after the user edited the schemas merges into those edits; it only imports the workflow picked last, and nothing once the user picks another source. The versions and item versions pages have their own layouts.
- `DatasetCombobox`, `DatasetVersions`, `DatasetCompareVersionToolbar`, `DatasetCompareVersionsList`, `ScorerSelector`, `DatasetTagsEditor` and `AddItemsToDatasetDialog` take their records, with a `…Skeleton` for the host to render meanwhile and an `…Error` when the load failed (`DatasetCompareVersionToolbarError`, `ScorerSelectorError` and `AddItemsToDatasetDialogError` take `onRetry`). Load every version page for them with `useAllDatasetVersions` from `@mastra/react/hooks/datasets`.
- The dialogs take promise actions: `CreateDatasetDialog`, `DeleteDatasetDialog`, `DatasetSchemaDialog`, CSV and JSON import, `AddDatasetItemDialog` (takes the `target` and a `picker` slot) and `SaveAsDatasetItemDialog` (takes a `picker` slot and the `datasetId` to save into, and waits for one before saving). Both offer `DatasetPicker`, `DatasetPickerSkeleton` and `DatasetPickerError` (with `onRetry`, and "Create dataset" when you offer it) for their picker slot, and `DatasetPickerIncomplete` (with `onRetry`) to render under the picker when only some of the datasets loaded. `DatasetPickerIncomplete` and `DatasetPickerLoadError` are also exported on their own, for your own dataset fields. The save-as `DatasetPicker` is controlled (`value`, `onValueChange`, `onCreateDataset`); pass the create dialog as the dialog's `children` instead of `renderCreateDatasetDialog`. Pass the picked dataset as `datasetId` only while your list has it, so a dataset that left the list never receives the item.
- The copy dialogs take one action that reports its progress: `DuplicateDatasetDialog` takes `onDuplicate` (instead of `onListItems`, `onCreateDataset` and `onAddItem`), `CreateDatasetFromItemsDialog` takes `onCreate` and `itemCount`, and `AddItemsToDatasetDialog` takes `onAdd`, `itemCount` and a `targetNotice` slot (e.g. `DatasetPickerIncomplete`) for when only some of the datasets loaded. Build each action from your dataset mutations and `copyOfItem`, which keeps the item's expected trajectory, tool mocks and request context in every copy.
- `DatasetItemFields` (`Input`, `GroundTruth`, `Trajectory`, `ToolMocks`, `RequestContext`, `Metadata`) are the JSON fields the add, save-as and edit forms share, with the `parse…Field` helpers and `parseFieldErrors` for the API's schema errors. All three forms now show those errors under the field they are about; `SaveAsDatasetItemDialog` used to only toast them. They clear as soon as the item changes, including when `AddDatasetItemDialog` switches the request context or the expected trajectory on or off, or edits its steps.
- The JSON import dialog starts over each time it opens, including when the host closes it.

```tsx
// Before
<DatasetsList datasets={datasets} isLoading={isLoading} search={search} experiments={experiments} />;

// After
if (datasets.isPending) return <DatasetsList.Skeleton />;
if (datasets.error && !datasets.data) return <DatasetsPageError error={datasets.error} />;

<DatasetsList datasets={filterDatasets(datasets.data, filters)} sort={sort} onSortChange={onSortChange}>
  <DatasetsList.Header />
  <DatasetsList.Rows summary={dataset => <ExperimentsCell dataset={dataset} />} />
  {datasets.isFetchingNextPage && <DatasetsList.LoadingMore />}
</DatasetsList>;
```

**Data hooks**

The datasets domain no longer exports data hooks. Call them from `@mastra/react` and pass what they load to the components.

- `useDatasets`, `useInfiniteDatasets`, `useDataset`, `useDatasetItems`, `useDatasetItem`, `useDatasetMutations` and the `DatasetsOrderBy`, `DatasetItemsOrderBy` and `DatasetTargetFilter` types are no longer re-exported from `@mastra/playground-ui/domains/datasets`. Import them from `@mastra/react/hooks/datasets`.
- `useTargetFilterFields(targetType)` is replaced by `targetFilterFields(targetType, { agents, workflows, scorers, processors })`, which builds the same `Target type` and `Target` filter fields from the entities you loaded. Only load the type that is picked.
- `targetAgentIds(dataset)` and `agentToolNames(agentIds, agents)` give the tool names to offer as mocks when adding an item to a dataset that targets agents.

```tsx
// Before
import { useDatasets, useTargetFilterFields } from '@mastra/playground-ui/domains/datasets';
const targetFields = useTargetFilterFields(filters.targetType);

// After
import { useDatasets } from '@mastra/react/hooks/datasets';
import { useAgents } from '@mastra/react/hooks/agents';
import { targetFilterFields } from '@mastra/playground-ui/domains/datasets';

const { data: agents } = useAgents({ queryOptions: { enabled: filters.targetType === 'agent' } });
const targetFields = targetFilterFields(filters.targetType, { agents });
```

**Experiments**

- `ExperimentsList` is a compound: `ExperimentsList` (takes `experiments`, `showUsage`, `sort`, `onSortChange`, `selection`), `Header`, `Rows`, and the footer you pick (`NoMatch`, `NextPage`, `LoadingMore`). Narrow and order the experiments with `filterExperiments` and `newestFirst`. `Rows` takes `datasetNames`, `targetRegistries`, `onDeleteExperiment`, and `usage` and `review` cell slots: `Usage`, `UsageSkeleton`, `UsageError`, `Review`, `ReviewSkeleton`, `ReviewError`. The `isLoading`, `search`, `statusFilter`, `datasetFilter`, `datasets`, `metricsByExperiment`, `reviewByExperiment` and paging props are gone. `ExperimentsPageLayout` and `ExperimentsPageError` frame the page.
- `ExperimentsComparison` is a compound: the root takes `experimentIds`, `experimentsById`, `rows` (from `buildComparisonRows`), `itemPanel` and `tracePanel`; then `Titles`, `Summary` (or `SummarySkeleton`) and `Rows`, whose `side` slot renders `SideCell` (or `SideCellSkeleton`). Render `Skeleton`, `Error` or `Empty` in its place while the comparison loads, fails or is empty. `ComparisonSideCell` takes no `isLoading`. `ComparisonItemPanel` is removed: render a `DatasetItemPanel` in `itemPanel`.
- `ExperimentKpis` is a compound: place `Cost`, `RunDuration`, `Tokens` and `AvgScore` cards, or their `…Skeleton`, as each record arrives.
- `ExperimentPageLayout` takes `breadcrumbs`, `headerActions` and `children`. `ExperimentBreadcrumbs` takes a loaded `experiment`; render `ExperimentBreadcrumbsSkeleton` otherwise. `ExperimentPageError` and `ExperimentNotFound` explain a failed or missing experiment.
- `ExperimentResultsList` is a compound over the columns you compose: build them with `itemIdColumn`, `statusColumn`, `inputColumn`, `outputAndErrorColumns`, `tagsColumn`, `scoresColumn`, `durationColumn`, `costColumn`, `tokensColumn` and `scorerColumns` (each column is `{ key, width, header, cell }`), then render `Header`, `Rows` (`onResultClick`, `featuredResultId`) or `Empty`, and your paging footer (`NextPage`, `LoadingMore`). Render `Error` (with `onRetry`) in the list's place when the first page fails, so a failed load never reads as a run without results. The cost and tokens columns draw `CostCell`/`TokensCell`, or `UsageCellSkeleton` while the usage loads. The `columns: {name,label,size}[]` config, `scoresByItemId`/`scorerIds` and `ExperimentResultsSection` are gone. `ExperimentResultsBulkActions` takes `onRequestReview` and `onAddTag` as promises instead of `isRequestingReview` / `isTagging`, and toasts a rejection.
- `ExperimentResultPanel` is a compound each host composes: `Header` with `RequestReview`, `MarkReviewed` and `Actions` (`ExperimentLink`, `TraceButton`, `Nav`), then `Content` (or `FeedbackTabs` around it) with `Metrics` (`Usage` or `UsageSkeleton`, `Details`, `Tags`, `Scores`) and `Payloads`. `ExperimentResultDetail` keeps the score and trace stack and hands its controls (`featuredScoreId`, `onScoreClick`, `showTrace`) to the panel you render as its children. `ExperimentItemPanel` is removed: compose the panel from `useExperimentItemPanel()`. `ExperimentItemPanelProvider` takes no `isLoadingResults` or `hasNextPage`: render the panel's `fallback` instead. A scorer that scored a result twice now shows one row per score: `ItemMetricScore` takes the score's `id`, and `itemMetrics` keys the row by it.

```tsx
// Before
<ExperimentsList experiments={experiments} isLoading={isLoading} search={search} metricsByExperiment={metrics} />;

// After
if (experiments.isPending) return <ExperimentsList.Skeleton showUsage={supportsMetrics} />;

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

**Expired sessions**

`DatasetsPageError`, `DatasetPageError`, `DatasetItems.Error`, `ExperimentsPageError`, `ExperimentPageError` and `LoadError` take a `sessionExpired` slot, shown when the request failed with a 401. Pass your way to log in again, e.g. `<SessionExpired />`. Without it, they show the server's reason.

```tsx
<DatasetsPageError error={datasets.error} sessionExpired={<SessionExpired variant="fill" />} />
```

**Module paths**

Each datasets and experiments component now has a module of its own. Imports from `@mastra/playground-ui` are unchanged. If you import a file directly (`@mastra/playground-ui/domains/…`), import from the package instead: `ScorerLabel` left `comparison/comparison-metric-list`, `ComparisonSideTitle` and `ComparisonSideSummary` left `comparison/comparison-side-header`, and the `DatasetItemsSortKey`, `DatasetItemsColumn` and `ExperimentReviewSummary` types left `items/dataset-items-list` and `experiment-row-cells`.
