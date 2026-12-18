---
'@mastra/connect': minor
---

Added an `onCursorRejected` option to `ConnectEventWorker`. When the events service rejects the worker's cursor and it can't resume from the last event's time, the worker starts again at the newest event and calls `onCursorRejected` first, so you can reconcile what the missed events would have changed:

```ts
const worker = new ConnectEventWorker(handlers, {
  onGap: () => reconcile(),
  onCursorRejected: () => reconcile(),
});
```

An error thrown from `onCursorRejected` is logged, and the worker keeps reading.
