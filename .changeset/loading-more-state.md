---
'@mastra/playground-ui': minor
---

Added `LoadingMore`, one loading state for a list's next page: a small spinner and "Loading more…", announced to screen readers. Keep it mounted and flip `loading`: its status region stays in place, so the change is announced. Every paged list now shows it instead of its own text, spinner or skeleton row: `DataList.NextPageLoading`, `TracesList.LoadingMore` and the datasets, dataset items, experiments, experiment results, threads, spans, logs, workflow runs, Factory board, transcript history and agent chat history lists.

```tsx
import { LoadingMore } from '@mastra/playground-ui/components/LoadingMore';

<LoadingMore loading={isFetchingNextPage} label="Loading more models" />;
```

`DataList.NextPageLoading` takes `label` (announced while the page loads) instead of `loadingText`, the Factory `LoadMoreSentinel` takes `loadingLabel` instead of `loadingIndicator`, and `BoardItemsSkeleton` no longer takes `rows` (it was only there for the old one-row loading state).

```tsx
// Before
<DataList.NextPageLoading isLoading setEndOfListElement={setEnd} loadingText="Loading" />
<LoadMoreSentinel label="Load more cards" loadingIndicator={<BoardItemsSkeleton rows={1} />} {...paging} />

// After
<DataList.NextPageLoading isLoading setEndOfListElement={setEnd} label="Loading more logs" />
<LoadMoreSentinel label="Load more cards" loadingLabel="Loading more cards" {...paging} />
```
