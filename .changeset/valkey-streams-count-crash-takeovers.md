---
'@mastra/valkey-streams': patch
---

**Fixed a step that crashes its worker being retried forever.** When a consumer crashed and another consumer reclaimed its event, the reclaim didn't count as a delivery, so `deliveryAttempt` stayed at 1 and `maxDeliveryAttempts` never applied. A reclaimed event now carries the number of times it was delivered, as it does on Redis Streams, so a step that keeps crashing workers fails the run after `maxDeliveryAttempts` deliveries.

**Events read just before `unsubscribe()` or `close()` are handled.** They were left pending, so a later reclaim counted a delivery the handler never saw.

**Added a per-subscription `maxDeliveryAttempts` subscribe option.** A grouped subscription can allow more or fewer deliveries than the pubsub's own cap.

```ts
await pubsub.subscribe('orders', handler, { group: 'billing', maxDeliveryAttempts: 3 });
```
