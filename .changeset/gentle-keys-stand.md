---
'@mastra/core': minor
---

Added `idempotencyKey` to `agent.sendNotificationSignal()`. A notification sent with a key gets one record per thread and key, even when several processes send it at the same moment. The send that stores the record handles it as its delivery policy decides. A later send with the same key is a duplicate: it isn't stored or handled again and returns the stored record with `duplicate: true`. A record that ended `failed` is sent again.

```ts
const result = await agent.sendNotificationSignal(
  {
    source: 'jobs',
    kind: 'job-finished',
    summary: 'Nightly export finished.',
    idempotencyKey: 'jobs:nightly-export:2026-12-11:finished',
  },
  { resourceId: 'user-123', threadId: 'thread-abc' },
);

if (result.duplicate) {
  // Another sender already reported this event; result.record is the stored record.
}
```

Only the send that stores the record handles it. If that sender stops before sending it, the record stays `pending` and later sends with the same key are duplicates, as with any notification whose sender stops mid-send.

The key can't be combined with `dedupeKey` or `coalesceKey`. Storage adapters get a new `createNotificationOnce()` method. Adapters that don't implement it still collapse repeated sends that don't overlap, but two sends at the same moment can both store the record, and a `failed` record is returned as a duplicate instead of being sent again.
