---
'@mastra/client-js': minor
'@mastra/react': patch
---

Added `idleTimeoutMs` to `processDataStream` on thread subscriptions. A connection left on a lost network, for example by a phone switching networks, can stay open without failing while nothing more arrives on it. With `idleTimeoutMs`, processing gives the stream up once it sends nothing, heartbeats included, for that long: it rejects, or subscribes again with `reconnect`. A Mastra server writes a heartbeat every 25 seconds on a quiet thread stream, so about 60 seconds tells a dead connection from a quiet thread.

```ts
const subscription = await agent.subscribeToThread({ threadId, withRunStatus: true });
await subscription.processDataStream({
  onChunk,
  idleTimeoutMs: 60_000,
  reconnect: true,
});
```

Without `idleTimeoutMs`, processing waits on the stream however long it stays silent, as before.
