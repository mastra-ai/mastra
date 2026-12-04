---
'@mastra/react': minor
---

Added `useThreadsListSource` and `threadRowId` to `@mastra/react/hooks/traces`. The hook loads the threads list page by page and, while the time range ends now, polls for threads that started or got a new trace since the list loaded, as `useTracesListSource` and `useSpansListSource` do for their lists.

```tsx
import { useThreadsListSource } from '@mastra/react/hooks/traces';

const list = useThreadsListSource({ query, rolling: true });
// list.threads, list.hasNextPage, list.fetchNextPage, ...
```
