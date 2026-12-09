---
'@mastra/redis-streams': minor
---

Upgraded the `redis` client to version 6. This fixes replies being matched to the wrong command after the connection to Redis was reset: subscribing failed with `reply is not iterable`, a publish was reported as failed after Redis had stored it, and an event could be delivered on the wrong topic.

The pubsub now follows the `redis` 6 client defaults.

**Breaking:** a command that waits more than 5 seconds to be sent, for example while the client reconnects, now fails instead of waiting (`commandOptions.timeout`). `publish` retries it. `subscribe` and the lease methods reject, and an acknowledgement is dropped, so its event is delivered again later. Raise the timeout if your Redis can take longer to come back, or set it to `undefined` to wait with no limit:

```ts
new RedisStreamsPubSub({
  url: process.env.REDIS_URL,
  redisOptions: { commandOptions: { timeout: 30_000 } },
});
```

**Breaking:** the client connects with protocol version 3 (RESP3). Set `RESP: 2` for a Redis-compatible server or proxy that rejects the `HELLO 3` handshake:

```ts
new RedisStreamsPubSub({ url: process.env.REDIS_URL, redisOptions: { RESP: 2 } });
```

**Breaking:** a `client` you pass must now come from `redis` 6.

TCP keep-alive probes now start after 30 seconds of idle time (was 5), and `maintNotifications` is `auto`.
