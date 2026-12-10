---
'@mastra/core': minor
---

Changed the default of `drain` in `mastra.shutdown()` from `'run'` to `'step'`. An instance that shuts down now stops taking workflow events as soon as shutdown begins. It finishes the steps it is executing, up to `drainTimeout`, and starts no further steps of its evented workflow and agent runs. Another instance on the same pubsub continues them from the next step.

This applies on a pubsub that redelivers unacknowledged events: Redis Streams, Valkey Streams and Google Cloud Pub/Sub. On Google Cloud Pub/Sub, update `@mastra/google-cloud-pubsub` as well. With a single instance, evented runs now continue when the next instance starts, and shutdown waits the whole `drainTimeout` for them.

To keep taking workflow events until the drain window ends, as before, pass `drain: 'run'`:

```ts
await mastra.shutdown({ drain: 'run' });
```
