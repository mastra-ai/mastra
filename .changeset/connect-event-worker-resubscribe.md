---
'@mastra/connect': minor
---

`ConnectEventWorker` now keeps running when its subscription ends, and retries failing handlers.

When the subscription ends, for example because the events service refused the token, the worker logs it and subscribes again with backoff (starting at 1 second, doubling up to `maxReconnectDelayMs`, 30 seconds by default), resuming after the last event it handled. `after` and `afterTimestamp` only apply to the first subscription. If the service rejects the cursor, the worker starts at the newest event. `stop()` ends reconnection.

A failing handler is retried before its event is logged and skipped: three attempts with backoff by default, set with `retry: { attempts, delayMs }`. A retry delay is capped at about 24.8 days, the longest Node's timers support.

```ts
const connectEvents = new ConnectEventWorker(handlers, {
  retry: { attempts: 5, delayMs: 500 },
  maxReconnectDelayMs: 60_000,
});
```
