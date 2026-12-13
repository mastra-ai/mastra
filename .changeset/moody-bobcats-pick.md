---
'@mastra/platform': minor
---

Added remote background conversations through `agent.conversation`, including thread subscriptions, tool approvals, suspended-run recovery, and explicit cancellation. Background turns continue after observers disconnect.

```ts
await agent.conversation.sendMessage({ resourceId, threadId, message: 'Summarize open requests.' });
```
