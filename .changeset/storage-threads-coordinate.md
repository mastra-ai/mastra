---
'@mastra/core': minor
---

Added `threadCoordination: 'storage'` to the `Mastra` config. Durable and evented agents then take a conversation through memory storage instead of a lease on the pubsub backend: a message sent to a second server while a reply is running waits for that reply and sees it, and runs no longer use, renew or lose a thread lease (#30069).

```ts
export const mastra = new Mastra({
  storage: new PostgresStore({ id: 'storage', connectionString: process.env.DATABASE_URL }),
  pubsub: new RedisStreamsPubSub({ url: process.env.REDIS_URL }),
  threadCoordination: 'storage',
});
```

The default stays `'lease'`. It applies to durable and evented agents with a fixed memory whose storage supports it; other agents keep using the lease. Every process that writes to the same threads must use the same setting, so let turns finish, resume or cancel parked runs, and restart all API and worker processes before switching in either direction. A run started under the other setting is refused on resume or recovery instead of running beside the new mode. See [Thread coordination](https://mastra.ai/docs/harness/durable-agents#thread-coordination).
