---
'@mastra/core': patch
---

Added `maxDeliveryAttempts` to `SubscribeOptions`, so a subscription can set its own delivery cap on pubsubs that support it. Redis Streams and Valkey Streams honor it on grouped subscriptions. Other pubsubs ignore it.

```ts
await pubsub.subscribe('orders', handler, { group: 'billing', maxDeliveryAttempts: 3 });
```
