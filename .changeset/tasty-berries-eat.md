---
'@mastra/react': patch
---

Added Factory hooks for a card's session: `useDraftCard` loads the card a draft starts a session for, `useSessionCard` loads the card holding a session's thread, and `useWorkItemSessionRepositoryQuery` loads the repository the card's session works in.

```tsx
import { useDraftCard, useSessionCard, useWorkItemSessionRepositoryQuery } from '@mastra/react/hooks/factory';

const draft = useDraftCard(factoryProjectId, workItemId);
const repository = useWorkItemSessionRepositoryQuery(factoryProjectId, draft.item);
const sessionCard = useSessionCard(factoryProjectId, sessionId, threadId);
```
