---
'@mastra/core': minor
---

Added durable AgentController run observation by `runId`, including failure details after reconnecting. `Session.sendMessage()` accepts an optional `runId` for new runs and ignores it when joining an active run. Pass `{ returnResult: true }` as the second argument to `sendMessage()` to observe admission through `accepted` on the returned promise. `Session.subscribe()` emits `run_status` lifecycle events when you pass `{ withRunStatus: true }`.

```typescript
const runId = 'order-command-123'
const unsubscribe = session.subscribe(
  event => {
    if (event.type === 'run_status') {
      console.log(event.runId, event.status)
    }
  },
  { withRunStatus: true },
)

await session.sendMessage({
  content: 'Place my order.',
  runId,
})

unsubscribe()
```
