---
'@mastra/redis-streams': minor
---

Upgraded the `redis` client to version 6. This fixes replies being matched to the wrong command after the connection to Redis was reset: subscribing failed with `reply is not iterable`, a publish was reported as failed after Redis had stored it, and an event could be delivered on the wrong topic.

**Breaking:** the client the pubsub creates from `url`, `redisOptions` or `cluster` now connects with protocol version 3 (RESP3). Set `RESP: 2` for a Redis-compatible server or proxy that rejects the `HELLO 3` handshake:

```ts
new RedisStreamsPubSub({ url: process.env.REDIS_URL, redisOptions: { RESP: 2 } });
```

**Breaking:** a `client` you pass must now come from `redis` 6. It keeps its own options, and `redis` 6 adds a 5 second `commandOptions.timeout` that rejects commands still queued while the client reconnects. `publish` retries them. `subscribe` and the lease methods reject, and an acknowledgement is dropped. Create your client without the timeout to keep those commands queued, as the clients the pubsub creates do:

```ts
import { RedisStreamsPubSub } from '@mastra/redis-streams';
import { createClient } from 'redis'; // "redis": "^6.4.0"

new RedisStreamsPubSub({
  client: createClient({ url: process.env.REDIS_URL, commandOptions: { timeout: undefined } }),
});
```

On the clients the pubsub creates, TCP keep-alive probes now start after 30 seconds of idle time (was 5), and `maintNotifications` is `auto`.
