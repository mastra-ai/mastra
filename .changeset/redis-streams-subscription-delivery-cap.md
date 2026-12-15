---
'@mastra/redis-streams': patch
---

Added a per-subscription `maxDeliveryAttempts` subscribe option. A grouped subscription can allow more or fewer deliveries than the pubsub's own `maxDeliveryAttempts`, while other subscriptions keep the pubsub's cap. Evented workflows use it to keep 2 deliveries past their step budget for publishing a run's failure.

```ts
await pubsub.subscribe('orders', handler, { group: 'billing', maxDeliveryAttempts: 3 });
```
