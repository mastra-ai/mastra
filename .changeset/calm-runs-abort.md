---
'@mastra/core': minor
'@mastra/inngest': patch
---

Added `runHooks.onAbort`, called once when a run is aborted, on every engine. It also fires for a run aborted while it waits suspended, for example for tool approval, from whichever process stops it.

```ts
const agent = new Agent({
  // ...
  runHooks: {
    onAbort: async ({ eventId, runId }) => {
      await audit.record(eventId, { runId, status: 'aborted' });
    },
  },
});
```
