---
'@mastra/deployer': minor
---

Added `server.drain`. Set it to `'step'` so the generated server hands its evented workflow and agent runs to another instance when it receives `SIGINT` or `SIGTERM`, instead of starting new steps until the drain window ends.

```ts
export const mastra = new Mastra({
  server: {
    drainTimeout: 60_000,
    drain: 'step',
  },
});
```
