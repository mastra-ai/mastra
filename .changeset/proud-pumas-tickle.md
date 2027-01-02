---
'@mastra/core': minor
---

Added separate admission and persistence acknowledgements to AgentController sessions. Existing calls still work:

```typescript
await session.sendMessage({ content: 'Place my order.' })
```

Pass `{ returnResult: true }` to observe each stage independently:

```typescript
const result = session.sendMessage({ content: 'Place my order.', runId: 'order-123' }, { returnResult: true })
const { runId } = await result.accepted
await result.persisted
await result
```

The supplied `runId` names a new run. If the message joins an active run, `accepted` reports that run's ID instead. `persisted` confirms a restartable checkpoint and input write or a stored follow-up. It rejects if Mastra can't confirm the write, which doesn't necessarily mean the message was lost.

Use `session.subscribe(listener, { withRunStatus: true })` to receive `run_status` events, including failure details. Replay after reconnect depends on retained PubSub history.
