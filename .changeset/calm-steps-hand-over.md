---
'@mastra/core': minor
---

Added `drain: 'step'` to `mastra.shutdown()` for rolling deploys. The instance that shuts down stops taking workflow events and finishes the steps it is executing, up to `drainTimeout`. Another instance on the same pubsub continues its evented workflow and agent runs from the next step.

Before, the instance kept starting new steps until the drain window ended, and the step still running at that point ran again on another instance.

```ts
await mastra.shutdown({ drainTimeout: 60_000, drain: 'step' });
```

It is supported on Redis Streams and Valkey Streams, and needs another instance running during the shutdown. The instance still waits, up to `drainTimeout`, for the runs it started to finish on the other instance. With a pubsub that doesn't redeliver unacknowledged events, Mastra logs a warning and drains runs as before.
