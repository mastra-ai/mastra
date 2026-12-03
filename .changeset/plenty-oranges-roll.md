---
'@mastra/playground-ui': minor
---

The threads domain no longer loads data. Load the threads list and the filter values with the hooks from `@mastra/react/hooks/traces`, and pass the results to `ThreadsExplorer`.

**Threads list**

`useThreadsListSource` and `threadRowId` moved to `@mastra/react/hooks/traces`. `useThreadsListRequest` now also returns `rolling` and `fixedStart`, so its result is what `useThreadsListSource` takes.

```tsx
// Before
import { useThreadsListRequest } from '@mastra/playground-ui/domains/threads/hooks/use-threads-list-request';
import { useThreadsListSource } from '@mastra/playground-ui/domains/threads/hooks/use-threads-list-source';

const { query } = useThreadsListRequest({ filters, capabilities, columns });
const list = useThreadsListSource({ query, rolling: filters.rolling, fixedStart: filters.datePreset === 'custom' });

// After
import { useThreadsListSource } from '@mastra/react/hooks/traces';
import { useThreadsListRequest } from '@mastra/playground-ui/domains/threads/hooks/use-threads-list-request';

const list = useThreadsListSource(useThreadsListRequest({ filters, capabilities, columns }));
```

**Threads filter fields**

`useThreadsFilterBarFields` takes the store's `capabilities` and the filter values as `suggestions`, loaded by `useThreadFilterSuggestions` from `@mastra/react/hooks/traces`.

```tsx
// Before
const fields = useThreadsFilterBarFields();

// After
import { useThreadFilterSuggestions } from '@mastra/react/hooks/traces';

const suggestions = useThreadFilterSuggestions();
const fields = useThreadsFilterBarFields({ capabilities, suggestions });
```
