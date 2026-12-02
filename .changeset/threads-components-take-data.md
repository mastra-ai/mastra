---
'@mastra/playground-ui': minor
---

The threads components no longer fetch data, and none of them takes an `isLoading` or `error` prop. `ThreadsExplorerBody` is replaced by the `ThreadsExplorer` compound component: your app loads the threads, the filter fields, the columns picker's support and the saved views, and passes them in. The component that calls a data hook picks what shows: `ThreadsExplorer.ListSkeleton` while the first page loads, `ThreadsExplorer.ListError` when it failed, then `ThreadsExplorer.List`. This lets any app feed the threads page from its own transport, as the traces and spans pages already do.

- `ThreadsExplorer` takes the store's `capabilities`, the list's `filters` and `columns`, the open thread and the loaded `threads`. Its parts are `Body`, `SavedViews`, `FilterBar`, `ColumnsMenu`, `List`, `ListSkeleton`, `ListError`, `LoadMore` and `LoadingMore`.
- `buildThreadsListQuery` builds the request for `useThreadsListSource` from the list's filters, and `resolveThreadsSupport` reads what the store supports from its capabilities.
- `ThreadsFilterBar` takes `fields` from `useThreadsFilterBarFields`, which moved to `hooks/use-threads-filter-bar-fields`. It no longer takes `disabled`: the time range stays usable while the list loads.
- Saved views show when your app passes `ThreadsExplorer.SavedViews` the result of `useObservabilitySavedViews({ page: 'threads', … })`.

```tsx
// Before
<ThreadsExplorerBody urlState={urlState} selectedThreadId={threadId} onSelectedThreadChange={setThreadId} />;

// After: the page calls the data hooks and picks each state
const filters = useObservabilityListFilters(urlState);
const columns = useTraceColumnPreferences({ scope: 'threads' });
const list = useThreadsListSource({
  query: buildThreadsListQuery(filters, resolveThreadsSupport(capabilities)),
  rolling: filters.rolling,
});
const fields = useThreadsFilterBarFields();
// A refresh in flight waits: a next-page request would cancel it.
const footer = list.isFetchingNextPage ? (
  <ThreadsExplorer.LoadingMore />
) : (
  list.hasNextPage && !list.isFetching && <ThreadsExplorer.LoadMore onLoadMore={list.fetchNextPage} />
);

<ThreadsExplorer
  capabilities={capabilities}
  filters={filters}
  columns={columns.preferences}
  onColumnsChange={columns.setPreferences}
  selectedThreadId={threadId}
  onSelectedThreadChange={setThreadId}
  threads={list.threads}
>
  <ThreadsExplorer.Body
    toolbar={<ThreadsExplorer.FilterBar fields={fields} />}
    fallback={list.error && <ThreadsExplorer.ListError error={list.error} />}
  >
    {list.isLoading ? <ThreadsExplorer.ListSkeleton /> : <ThreadsExplorer.List footer={footer} />}
  </ThreadsExplorer.Body>
</ThreadsExplorer>;
```
