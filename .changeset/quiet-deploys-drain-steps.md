---
'@mastra/deployer': minor
---

Added `server.drain`. Set it to `'step'` so the generated server hands its evented workflow and agent runs to another instance when it receives `SIGINT` or `SIGTERM`. Once the HTTP drain is over, it stops starting new steps and finishes the ones it is executing, up to `drainTimeout`.

```ts
export const mastra = new Mastra({
  server: {
    drainTimeout: 60_000,
    drain: 'step',
  },
});
```
