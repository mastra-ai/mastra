---
'@mastra/core': minor
---

Added durable AgentController run status lookup by authoritative `runId` or caller-provided `signalId`, including terminal failure details after reconnecting. `Session.sendMessage()` accepts a stable `signalId` that can be passed to `Session.getRunStatus({ signalId })` to resolve the authoritative `runId` and its current or terminal status.

```typescript
const signalId = 'order-command-123'
const send = session.sendMessage({
  content: 'Place my order.',
  signalId,
})

const status = await session.getRunStatus({ signalId })
await send
```
