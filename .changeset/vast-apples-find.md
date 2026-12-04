---
'@mastra/react': minor
---

Added the observability data hooks that `@mastra/playground-ui` used to define. Your app now loads traces, spans and saved views with `@mastra/react` and passes the results to the `@mastra/playground-ui` components, which no longer fetch.

**New in `@mastra/react/hooks/traces`**

- Lists and charts: `useTracesListSource`, `useSpansListSource`, `useTracesHistogram` and `useSpansHistogram`
- Filters and columns: `useTraceFilterSuggestions`, `useSpanFilterSuggestions`, `useTracesCapabilities` and `useTraceColumnsSupport`
- Trace details: `useOpenTraceUsage`, `useThreadTraceSpans` and `useTraceAsItemData`

**New `@mastra/react/hooks/observability` entry**

- `useSavedViewRecords` lists and writes one page's saved views through your `SavedViewsSource`
- `useObservabilityViews`, `useListHeadPoll` and `useListAnchor` keep a live list up to date
- The list polling helpers (`mergeHeadRows`, `observabilityListQueryOptions` and the `OBSERVABILITY_LIST_*` constants) and the saved view types (`SavedViewsSource`, `SavedViewRecord`, `SavedViewNameTakenError`)

```tsx
import { useSavedViewRecords } from '@mastra/react/hooks/observability';
import { useTracesListSource } from '@mastra/react/hooks/traces';
import { useTracesListRequest } from '@mastra/playground-ui/domains/traces/hooks/use-traces-list-request';

const list = useTracesListSource(useTracesListRequest({ filters, sort, columns, capabilities }));
const store = useSavedViewRecords({ source, page: 'traces', queryKeyScope: ['project', projectId] });
```
