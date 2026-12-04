---
'@mastra/playground-ui': minor
---

The traces, spans and observability domains no longer define or re-export data hooks. Load their data with the hooks from `@mastra/react/hooks/traces` and `@mastra/react/hooks/observability`, and pass the results to the components.

**Why:** a domain component or hook in `@mastra/playground-ui` should only render what it is given. Keeping every request in `@mastra/react` lets Studio, Platform and the MCP apps load the same records their own way.

**Request hooks replace the query hooks**

Each `use…Query` hook is replaced by a `use…Request` hook. It returns the arguments of the `@mastra/react` hook that loads the record.

| Removed                                   | Use instead                                                                  |
| ----------------------------------------- | ---------------------------------------------------------------------------- |
| `useTracesListQuery`                      | `useTracesListSource(useTracesListRequest(…))`                               |
| `useTracesHistogramQuery`                 | `useTracesHistogram(useTracesHistogramRequest(…))`                           |
| `useTracesDiscoveryQuery`                 | `useTraceMetadataFilterFields(useTracesDiscoveryRequest(…))`                 |
| `useTracesFilterSuggestionsQuery`         | `useTraceFilterSuggestions(useTracesFilterSuggestionsRequest(…))`            |
| `useSpansHistogramQuery`                  | `useSpansHistogram(useSpansHistogramRequest(…))`                             |
| `useTracesUsageQuery`                     | `useTraceUsage` from `@mastra/react/hooks/traces`                            |
| `useColumnsMenuSupport`                   | `useTraceColumnsSupport` from `@mastra/react/hooks/traces`                   |

`useTracesListSource`, `useSpansListSource`, `useTracesCapabilities`, `useOpenTraceUsage`, `useThreadTraceSpans`, `useTraceAsItemData` and `useObservabilityViews` moved to `@mastra/react`. So did the list polling helpers: `mergeHeadRows`, `useListHeadPoll`, `useListAnchor`, `observabilityListQueryOptions` and the `OBSERVABILITY_LIST_*` constants. The re-exports of `useTraces`, `useTraceQuery`, `useTraceSpans`, `useSpanDetail`, `useBranch` and the other `@mastra/react/hooks/traces` hooks are removed. `useDownloadTraceJson` and `useLiveToolCalls` are no longer exported.

```tsx
// Before
import { useTracesListQuery } from '@mastra/playground-ui/domains/traces/hooks/use-traces-list-query';

const list = useTracesListQuery({ filters, sort, columns, capabilities });

// After
import { useTracesListSource } from '@mastra/react/hooks/traces';
import { useTracesListRequest } from '@mastra/playground-ui/domains/traces/hooks/use-traces-list-request';

const list = useTracesListSource(useTracesListRequest({ filters, sort, columns, capabilities }));
```

**`TracesExplorer` takes `traces`**

`TracesExplorer` takes the loaded traces as `traces` (the `data` of `useTracesListSource`) instead of `rows`.

```tsx
// Before
<TracesExplorer rows={rows} {...props} />

// After
<TracesExplorer traces={list.data} {...props} />
```

**Spans filter fields**

`useSpansFilterBarFields` takes the filter values as `suggestions`, loaded by `useSpanFilterSuggestions` from `@mastra/react/hooks/traces`.

**Saved views**

`SavedViewsProvider` no longer takes `source` or `queryKeyScope`. Load the page's views with `useSavedViewRecords` and pass them to `useObservabilitySavedViews` as `store`. `SavedViewsSource`, `SavedViewRecord` and `SavedViewNameTakenError` are now exported from `@mastra/react/hooks/observability`.

```tsx
// Before
<SavedViewsProvider source={source} queryKeyScope={['project', projectId]} canEdit={canEdit}>
  {page}
</SavedViewsProvider>;

const views = useObservabilitySavedViews({ page: 'traces', searchParams, setSearchParams, columns });

// After
import { useSavedViewRecords } from '@mastra/react/hooks/observability';

<SavedViewsProvider canEdit={canEdit}>{page}</SavedViewsProvider>;

const store = useSavedViewRecords({ source, page: 'traces', queryKeyScope: ['project', projectId] });
const views = useObservabilitySavedViews({ page: 'traces', store, searchParams, setSearchParams, columns });
```
