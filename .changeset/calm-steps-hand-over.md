---
'@mastra/core': minor
---

Added `drain: 'step'` to `mastra.shutdown()` for rolling deploys. The instance that shuts down stops taking workflow events, finishes the steps it is executing, and another instance on the same pubsub continues its evented workflow and agent runs from the next step.

Before, the instance kept starting new steps until the drain window ended, and the step still running at that point ran again on another instance.

```ts
await mastra.shutdown({ drainTimeout: 60_000, drain: 'step' });
```

It needs a pubsub that redelivers unacknowledged events, such as Redis Streams, and another instance running during the shutdown. With any other pubsub, Mastra logs a warning and drains runs as before.
