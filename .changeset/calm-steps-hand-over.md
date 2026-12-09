---
'@mastra/core': minor
---

`mastra.shutdown()` now stops taking workflow events as soon as it begins. The instance finishes the steps it is executing, up to `drainTimeout`, and starts no further steps of its evented workflow and agent runs. Another instance on the same pubsub continues them from the next step.

Before, the instance kept starting new steps until the drain window ended, and the step still running at that point ran again on another instance.

This applies on a pubsub that redelivers unacknowledged events: Redis Streams, Valkey Streams and Google Cloud Pub/Sub. On Google Cloud Pub/Sub, update `@mastra/google-cloud-pubsub` as well. With a single instance, evented runs now continue when the next instance starts, and shutdown waits the whole `drainTimeout` for them.

To keep taking workflow events until the drain window ends, pass `drain: 'run'`:

```ts
await mastra.shutdown({ drain: 'run' });
```
