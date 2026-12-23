---
'@mastra/core': patch
---

Fixed durable agents dropping the `onStepFinish`, `onFinish`, `onError`, and `onAbort` callbacks in an agent's `defaultOptions` when the process that started the run is gone. Whichever process runs the step now calls them, right after the run's `runHooks`, so they fire on another evented worker, after recovery, and when nobody reads the stream.

The callback receives the same payload as a callback passed to `stream()` on a durable run, plus an `eventId` that stays the same if the engine delivers the event again, so you can skip events you already handled. Its `files` is empty, where a callback passed to `stream()` gets the generated files; each step's `content` still has them. A callback that throws or takes longer than 30 seconds is logged, and the run continues. A callback passed to `stream()` still replaces the default and is called only by the stream that started the run. `usedFallbackValue` is `undefined` in an `onFinish` from `defaultOptions`, because the process running the step can't tell whether structured output fell back to `fallbackValue`. As with a callback passed to `stream()`, `request` holds the provider request only when the process calling the callback made the run's last model call.

Each step in an `onStepFinish` or `onFinish` from `defaultOptions` has the step's `reasoning` entries and `sources`, even when another process ran the step, and its tool calls carry the arguments your output processors emitted. As with a callback passed to `stream()` on a durable run, the `reasoning`, `reasoningText`, and `sources` of `onFinish` itself are empty, so read them from `steps`.

When a resumed run fails before its first step runs, the `onError` that `defaultOptions` give the resume is called, resolved with the resume's request context.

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
