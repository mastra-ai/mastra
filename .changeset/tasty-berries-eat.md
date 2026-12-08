---
'@mastra/react': minor
---

Added Factory hooks for a card's session: `useDraftCard` loads the card a draft starts a session for, `useSessionCard` loads the card holding a session's thread, and `useWorkItemSessionRepositoryQuery` loads the repository the card's session works in. A route loader can prefetch that repository with `workItemSessionRepositoryQueryOptions`, once the card has loaded.

```tsx
import {
  useDraftCard,
  useSessionCard,
  useWorkItemSessionRepositoryQuery,
  workItemQueryOptions,
  workItemSessionRepositoryQueryOptions,
} from '@mastra/react/hooks/factory';

const draft = useDraftCard(factoryProjectId, workItemId);
const repository = useWorkItemSessionRepositoryQuery(factoryProjectId, draft.item);
const sessionCard = useSessionCard(factoryProjectId, sessionId, threadId);

// In a route loader
const item = await queryClient.query(workItemQueryOptions(factory, workItemId));
if (item) await queryClient.query(workItemSessionRepositoryQueryOptions(factory, item));
```
