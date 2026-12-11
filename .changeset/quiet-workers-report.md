---
'@mastra/core': patch
---

Fixed durable agents dropping the `onStepFinish`, `onFinish`, `onError`, and `onAbort` callbacks in an agent's `defaultOptions` when the process that started the run is gone. Whichever process runs the step now calls them, right after the run's `runHooks`, so they fire on another evented worker, after recovery, and when nobody reads the stream.

The callback receives the same payload as on a regular agent, plus an `eventId` that stays the same if the engine delivers the event again, so you can skip events you already handled. A callback that throws is logged and doesn't fail the run. A callback passed to `stream()` still replaces the default and is called only by the stream that started the run. `usedFallbackValue` is `undefined` in an `onFinish` from `defaultOptions`, because the process running the step can't tell whether structured output fell back to `fallbackValue`. `files` is empty on durable runs; the files are in the step's `content`.

`onStepFinish` and `onFinish` on durable runs now also report each step's `reasoning` entries and `sources`, which used to be empty.

```typescript
const agent = new Agent({
  // ...
  durable: { executionEngine: 'evented' },
  defaultOptions: {
    // Called by the process that finishes the run, even if the caller is gone
    onFinish: async ({ eventId, totalUsage }) => {
      await usage.record(eventId, totalUsage.totalTokens);
    },
  },
});
```
