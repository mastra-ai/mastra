---
'@mastra/core': minor
---

Added `idempotencyKey` to `agent.sendNotificationSignal()`. A notification sent with a key gets one record per thread and key, even when several processes send it at the same moment. The send that stores the record handles it as its delivery policy decides. A later send with the same key is a duplicate: it isn't stored or handled again and returns the stored record with `duplicate: true`. A record that ended `failed` is sent again.

The key deduplicates the record. Delivery of that one record can still be retried after a failed attempt, or when a claim expires because sending ran past two minutes or the process sending it stopped, so a recipient can see the notification more than once in those cases.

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

The key can't be combined with `dedupeKey` or `coalesceKey`. Storage adapters get a new `createNotificationOnce()` method. Adapters that don't implement it still collapse repeated sends that don't overlap, but two sends at the same moment can both store the record, and a `failed` record is returned as a duplicate instead of being sent again.

Scheduled notifications are now claimed before they're sent, through a new `claimNotificationSchedule()` storage method, so a keyed send and the dispatcher, or two dispatchers running at the same time, no longer both send the same notification.
