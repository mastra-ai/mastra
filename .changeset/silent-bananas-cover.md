---
'@mastra/react': minor
---

Added `threadSubscriptionError` to `useChat`. It holds the error when the thread subscription request fails, so a view waiting on `initialHistoryPagination` can stop loading and show the failure. It clears when the next attempt starts, such as the one a send makes.

```tsx
const chat = useChat({ agentId, resourceId, threadId, enableThreadSignals: true, withInitialHistory: true });

if (chat.threadSubscriptionError) {
  return <p>This thread could not be loaded.</p>;
}
```
