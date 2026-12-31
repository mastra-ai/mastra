---
'@mastra/core': minor
---

**Agents that aren't durable now need a storage that holds threads when you run several servers**

Your database now keeps track of which reply has a thread, as it already does for durable agents. Before, these agents used a lease in PubSub, which could mix replies up or lose a message. Durable and Inngest agents work as before.

Use one of these, for both `Memory` and the `storage` on `Mastra`:

- PostgreSQL, MySQL, MSSQL or Durable Objects
- libSQL, except as an embedded replica (`syncUrl`)
- MongoDB on a replica set or sharded cluster
- Cloudflare D1 through a Workers binding

With anything else, each server only knows its own replies, also when you use Redis. Servers can then answer in the same thread at the same time, and you can only follow or stop a reply on the server that runs it. With a single server, any storage is fine.

```ts
export const mastra = new Mastra({
  agents: { support },
  // Shared by all servers
  storage: new PostgresStore({ id: 'mastra-storage', connectionString: process.env.DATABASE_URL! }),
  pubsub: new RedisStreamsPubSub({ url: process.env.REDIS_URL! }),
});
```

When you upgrade, stop the old servers before the new ones take traffic. An old and a new server don't see each other's replies.

**Fixed**

- Queued messages now each get their own reply, with the request context of the person who sent them. ([#31255](https://github.com/mastra-ai/mastra/issues/31255))
- Messages sent to different servers are answered in the order they came in, one at a time. ([#33039](https://github.com/mastra-ai/mastra/issues/33039))
- Replies that waited for the same approval no longer start together, and you can still answer every approval afterwards. ([#31494](https://github.com/mastra-ai/mastra/issues/31494))
- A message sent just as a reply ends is no longer lost. ([#27999](https://github.com/mastra-ai/mastra/issues/27999))
- You can approve a tool call, stop a reply, or send it a message from any server. Stopping a reply that waits for an approval also works when its server is gone.

**What else changes**

- `sendMessage()` waits behind an open approval, also after a restart. Before, a restarted server answered it right away.
- After a crash, the next message in that thread can wait up to 15 seconds, also with a single server.
- When a server can't reach the database for about 15 seconds, its running replies end with an error.

See [running across processes](https://mastra.ai/docs/signals/running-across-processes#threads-in-shared-storage).
