---
'@mastra/react': minor
---

Added `threadSubscriptionError` to `useChat`. It holds the error when the thread subscription request fails, so a view waiting on `initialHistoryPagination` can stop loading and show the failure. It stays set while a retry, such as the one a send makes, is in flight, and clears once an attempt opens the subscription.

```tsx
const chat = useChat({ agentId, resourceId, threadId, enableThreadSignals: true, withInitialHistory: true });

if (chat.threadSubscriptionError) {
  return <p>This thread could not be loaded.</p>;
}
```
