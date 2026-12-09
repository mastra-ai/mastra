---
'@mastra/deployer': minor
---

The generated server now hands its evented workflow and agent runs to another instance when it receives `SIGINT` or `SIGTERM`. Once the HTTP drain is over, it stops starting new steps and finishes the ones it is executing, up to `drainTimeout`.

The handoff happens on a pubsub that redelivers unacknowledged events: Redis Streams, Valkey Streams and Google Cloud Pub/Sub.

Added `server.drain`. Set it to `'run'` to keep starting new steps until the drain window ends:

```ts
export const mastra = new Mastra({
  server: {
    drain: 'run',
  },
});
```
