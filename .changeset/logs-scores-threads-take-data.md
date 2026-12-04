---
'@mastra/playground-ui': minor
---

The logs, scores, threads and capabilities components no longer fetch data, and none of them takes a loading flag. Your app calls the data hooks from `@mastra/react` and passes what they load in. The component that calls the hook picks what shows: the part's `Skeleton` while it loads, then the part with the records.

**Logs**

- `LogsListView` takes no `isLoading`, `isFetchingNextPage`, `hasNextPage` or `setEndOfListElement`. Render `LogsListView.Skeleton` while the first page loads. Pass the paging footer as `footer`: `LogsListView.LoadingMore` while the next page loads, `LogsListView.NextPage` otherwise. Both take `setEndOfListElement` from `useLogs`.
- `LogView.List` takes no `isLoading` or `isFetchingNextPage`. Render `LogView.Skeleton` while the first lines load. `onFetchNextPage` returns a promise, as an infinite query's `fetchNextPage` does: the list shows its loading line until the promise settles and asks for no other page meanwhile.
- `LogsToolbar` takes `disabled` instead of `isLoading`.
- `useLogs` is no longer re-exported from `@mastra/playground-ui/domains/logs`. Import it from `@mastra/react/hooks/logs`.

```tsx
// Before
<LogsListView
  logs={logs}
  isLoading={isLoading}
  isFetchingNextPage={isFetchingNextPage}
  hasNextPage={hasNextPage}
  setEndOfListElement={setEndOfListElement}
  logIdMap={logIdMap}
  onLogClick={onLogClick}
/>;

// After
import { useLogs } from '@mastra/react/hooks/logs';

const logs = useLogs({ filters, orderBy });
if (logs.isLoading) return <LogsListView.Skeleton />;

<LogsListView
  logs={logs.data ?? []}
  logIdMap={logIdMap}
  onLogClick={onLogClick}
  footer={
    logs.isFetchingNextPage ? (
      <LogsListView.LoadingMore setEndOfListElement={logs.setEndOfListElement} />
    ) : (
      <LogsListView.NextPage setEndOfListElement={logs.setEndOfListElement} />
    )
  }
/>;
```

```tsx
// Before
<LogView.List
  logs={lines}
  logIdMap={logIdMap}
  isLoading={logs.isLoading}
  hasNextPage={logs.hasNextPage}
  isFetchingNextPage={logs.isFetchingNextPage}
  onFetchNextPage={logs.fetchNextPage}
/>;

// After
if (logs.isLoading) return <LogView.Skeleton />;

<LogView.List logs={lines} logIdMap={logIdMap} hasNextPage={logs.hasNextPage} onFetchNextPage={logs.fetchNextPage} />;
```

**Scores**

- `TraceScoresTab` and `TraceScoresList`, which loaded a span's scores themselves, are removed. Load a page with `useTraceSpanScores` and render `TraceScoresTabView` or `TraceScoresListView`. They take the loaded `scores`, `onScoreSelect` and `onPageChange` (you keep the page index), and no `isLoading`. Render their `Skeleton` while the scores load and their `Empty` part when there are none.
- `SpanScoring` requires `scorers` and takes no `isLoadingScorers`. Render `TracePanel.ScorerPickerSkeleton` while the scorers load and `TracePanel.ScorerPickerError` when they failed.
- `useScorers`, `useScorer`, `useScoresByScorerId`, `getScoresRefetchInterval`, `useTraceSpanScores`, `getTraceSpanScoresRefetchInterval` and `useTriggerScorer` are no longer re-exported from `@mastra/playground-ui/domains/scores`. Import them from `@mastra/react/hooks/scores`.

```tsx
// Before
<TraceScoresList traceId={traceId} spanId={spanId} onScoreSelect={openScore} />;

// After
import { useTraceSpanScores } from '@mastra/react/hooks/scores';

const [page, setPage] = useState(0);
const scores = useTraceSpanScores({ traceId, spanId, page });
if (scores.isLoading) return <TraceScoresListView.Skeleton />;
if (!scores.data) return <TraceScoresListView.Empty />;
return <TraceScoresListView scores={scores.data} onScoreSelect={openScore} onPageChange={setPage} />;
```

**Threads**

- `useThreadsListSource`, `threadRowId` and `UseThreadsListSourceArgs` moved to `@mastra/react/hooks/traces`.
- `useThreadsFilterBarFields` takes the store's `capabilities` and the `entityNames` and `environments` to suggest, instead of loading them.

```tsx
// Before
import { useThreadsFilterBarFields, useThreadsListSource } from '@mastra/playground-ui/domains/threads/hooks';

const fields = useThreadsFilterBarFields();

// After
import { useThreadsFilterBarFields } from '@mastra/playground-ui/domains/threads/hooks';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useEntityNames, useEnvironments, useThreadsListSource } from '@mastra/react/hooks/traces';

const { data: capabilities } = useObservabilityCapabilities();
const { data: entityNames } = useEntityNames();
const { data: environments } = useEnvironments();
const fields = useThreadsFilterBarFields({ capabilities, entityNames, environments });
```

**Capabilities**

`@mastra/playground-ui/domains/capabilities` is removed. Import `useObservabilityCapabilities`, `useTraceQueryAvailable`, `useFeedbackAvailable` and the other capability hooks from `@mastra/react/hooks/capabilities`.

```tsx
// Before
import { useTraceQueryAvailable } from '@mastra/playground-ui/domains/capabilities';

// After
import { useTraceQueryAvailable } from '@mastra/react/hooks/capabilities';
```
