---
'@mastra/core': minor
---

Added durable AgentController run status lookup by authoritative `runId` or caller-provided `signalId`, including terminal failure details after reconnecting. `Session.sendMessage()` accepts a stable `signalId` while preserving its existing blocking `Promise<void>` behavior.

```typescript
const signalId = 'order-command-123'
const send = session.sendMessage({
  content: 'Place my order.',
  signalId,
})

const status = await session.getRunStatus({ signalId })
await send
```
