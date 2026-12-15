---
'@mastra/deployer': minor
---

Changed the default of `server.drain` from `'run'` to `'step'`. When the generated server receives `SIGINT` or `SIGTERM`, it now hands its evented workflow and agent runs to another instance. Once the HTTP drain is over, it stops starting new steps and finishes the ones it is executing, up to `drainTimeout`.

The handoff happens on a pubsub that redelivers unacknowledged events: Redis Streams, Valkey Streams and Google Cloud Pub/Sub. With a single instance, evented runs now continue when the next instance starts.

To keep starting new steps until the drain window ends, as before, set `server.drain` to `'run'`:

```ts
export const mastra = new Mastra({
  server: {
    drain: 'run',
  },
});
```
