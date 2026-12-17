---
'@mastra/core': minor
'@mastra/client-js': patch
'@mastra/redis-streams': patch
'@mastra/valkey-streams': patch
---

Added durable AgentController run observation by authoritative `runId` or caller-provided `signalId`, including terminal failure details after reconnecting. `Session.subscribe()` now emits `run_status` lifecycle events, and `Session.getRunStatus()` provides point-in-time lookup from the retained thread journal without loading message history. Redis Streams and Valkey Streams support lookup after a restart while the journal entries are retained.

```typescript
const signalId = 'order-command-123'
const unsubscribe = session.subscribe(event => {
  if (event.type === 'run_status') {
    console.log(event.runId, event.status)
  }
})

await session.sendMessage({
  content: 'Place my order.',
  signalId,
})

const status = await session.getRunStatus({ signalId })
unsubscribe()
```
