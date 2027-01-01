---
'@mastra/core': minor
---

**Agents that aren't durable can now share threads between servers through your database**

Your database keeps track of which reply has a thread, as it already does for durable agents. We recommend this when you run several servers. Use one of these, for both `Memory` and the `storage` on `Mastra`:

- PostgreSQL, MySQL, MSSQL or Durable Objects
- libSQL, except as an embedded replica (`syncUrl`)
- MongoDB on a replica set or sharded cluster
- Cloudflare D1 through a Workers binding

With other storage, servers coordinate through a lease in PubSub, as before. Inngest agents do too.

```ts
export const mastra = new Mastra({
  agents: { support },
  // Shared by all servers
  storage: new PostgresStore({ id: 'mastra-storage', connectionString: process.env.DATABASE_URL! }),
  pubsub: new RedisStreamsPubSub({ url: process.env.REDIS_URL! }),
});
```

When you upgrade with one of these, stop the old servers before the new ones take traffic. An old and a new server don't see each other's replies.

**Fixed with these storages**

- Queued messages now each get their own reply, with the request context of the person who sent them. ([#31255](https://github.com/mastra-ai/mastra/issues/31255))
- Messages sent to different servers are answered in the order they came in, one at a time. ([#33039](https://github.com/mastra-ai/mastra/issues/33039))
- Replies that waited for the same approval no longer start together, and you can still answer every approval afterwards. ([#31494](https://github.com/mastra-ai/mastra/issues/31494))
- A message sent just as a reply ends is no longer lost. ([#27999](https://github.com/mastra-ai/mastra/issues/27999))
- You can approve a tool call, stop a reply, or send it a message from any server. Stopping a reply that waits for an approval also works when its server is gone.

**What else changes with them**

- Messages wait until an open approval is answered, without a time limit and also after a restart. You can still answer the approval later. Before, they were answered after a restart or about 30 minutes.
- After a crash, the next message in that thread can wait up to 15 seconds, also with a single server.
- Each reply stores two small extra rows. [`retention`](https://mastra.ai/reference/storage/retention) can remove them.
- Apps with `disableInit: true` must run the migrations before the new version starts.

See [running across processes](https://mastra.ai/docs/signals/running-across-processes#threads-in-shared-storage).
