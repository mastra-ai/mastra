---
'@mastra/core': patch
---

Evented workflows now fail a run after the number of deliveries your pubsub allows, instead of a fixed 3. A pubsub reports its cap through the new read-only `maxDeliveryAttempts` property. When it reports none, or the cap is `Infinity`, workflows still fail a run after 3 deliveries, so retries stay bounded.

```ts
const pubsub = new RedisStreamsPubSub({ maxDeliveryAttempts: 8 });
// A workflow step that keeps failing with a transient error is now retried up to 8 times before the run fails.
```
