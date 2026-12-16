---
'@mastra/playground-ui': minor
---

Added `LoadingMore`, one loading state for a list's next page: a small spinner and "Loading more…", announced to screen readers. Keep it mounted and flip `loading`: its status region stays in place, so the change is announced. Every paged list now renders it directly: datasets, dataset items, experiments, experiment results, traces, spans, threads, logs, scores, schedule triggers, workflow runs, the Factory board and Rules, and the transcript and agent chat history.

```tsx
import { LoadingMore } from '@mastra/playground-ui/components/LoadingMore';

<LoadingMore loading={isFetchingNextPage} label="Loading more datasets" />;
```

The per-list loading parts are removed in favor of `LoadingMore`: `DatasetsList.LoadingMore`, `DatasetItems.LoadingMore`, `ExperimentsList.LoadingMore`, `ExperimentResultsList.LoadingMore`, `TracesExplorer.LoadingMore`, `SpansExplorer.LoadingMore`, `ThreadsExplorer.LoadingMore`, `WorkflowRecentRuns.LoadingMore`, `LogsListView.LoadingMore` and `TracesList.LoadingMore`. `DataList.NextPageLoading` is now only the end-of-list sentinel (no `isLoading` or `loadingText`), the Factory `LoadMoreSentinel` takes `loadingLabel` instead of `loadingIndicator`, and `BoardItemsSkeleton` no longer takes `rows`.

```tsx
// Before
{isFetchingNextPage && <DatasetsList.LoadingMore />}
<DataList.NextPageLoading isLoading={isFetchingNextPage} setEndOfListElement={setEnd} loadingText="Loading" />
<LoadMoreSentinel label="Load more cards" loadingIndicator={<BoardItemsSkeleton rows={1} />} {...paging} />

// After
<LoadingMore loading={isFetchingNextPage} label="Loading more datasets" />
<LoadingMore loading={isFetchingNextPage} label="Loading more logs" />
<DataList.NextPageLoading setEndOfListElement={setEnd} />
<LoadMoreSentinel label="Load more cards" loadingLabel="Loading more cards" {...paging} />
```
