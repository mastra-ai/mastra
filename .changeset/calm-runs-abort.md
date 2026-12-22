---
'@mastra/core': minor
'@mastra/inngest': patch
---

Added `runHooks.onAbort`, called once when a run is aborted, on every engine. It also fires for a run aborted while it waits suspended, for example for tool approval, in the process whose abort ends the stored run. That abort doesn't wait for the hook, so a host that stops right after answering it, such as a serverless function, may skip the report.

On Inngest, a resumed run that Inngest cancels is reported to `runHooks.onAbort`, and one that fails is reported to `runHooks.onError`.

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
