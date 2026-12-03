---
'@mastra/react': minor
---

Added `useThreadsListSource` and `useThreadFilterSuggestions` to `@mastra/react/hooks/traces`, the threads data hooks that `@mastra/playground-ui` used to define. Your app now loads the threads list and its filter values with `@mastra/react` and passes them to `ThreadsExplorer`, which no longer fetches.

- `useThreadsListSource` loads the threads list page by page. While the time range ends now, it also picks up new threads and threads that got a new trace.
- `useThreadFilterSuggestions` loads the entity names and environments the threads filter bar suggests.

```tsx
import { useThreadFilterSuggestions, useThreadsListSource } from '@mastra/react/hooks/traces';
import { useThreadsFilterBarFields } from '@mastra/playground-ui/domains/threads/hooks/use-threads-filter-bar-fields';
import { useThreadsListRequest } from '@mastra/playground-ui/domains/threads/hooks/use-threads-list-request';

const list = useThreadsListSource(useThreadsListRequest({ filters, capabilities, columns }));
const suggestions = useThreadFilterSuggestions();
const fields = useThreadsFilterBarFields({ capabilities, suggestions });
```
