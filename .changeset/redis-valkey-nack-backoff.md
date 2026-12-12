---
'@mastra/redis-streams': patch
'@mastra/valkey-streams': patch
---

Fixed workflows failing permanently when a step-execution API was briefly unavailable with split workers on Redis or Valkey Streams. A nacked event was redelivered immediately, so a short outage used up `maxDeliveryAttempts` within milliseconds. Redelivery now backs off, starting at 1 second and doubling up to 30 seconds. Set `redeliveryDelayMs` to change the starting delay, or `0` to redeliver immediately. `unsubscribe()` and `close()` end a pending delay early so shutdown isn't held up.

```ts
const pubsub = new RedisStreamsPubSub({ url: process.env.REDIS_URL, redeliveryDelayMs: 500 });
```
