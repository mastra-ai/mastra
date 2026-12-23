---
'@mastra/core': minor
---

Durable agents now answer one message at a time per thread, also when several servers share a database. Before, two messages sent to different servers at the same moment could be answered in parallel, and the second answer didn't know about the first. On the evented engine, the second message could also fail.

```typescript
// Two servers that share one database
const memory = { thread: 'thread-1', resource: 'user-1' };

// Returns while the reply is still being written
await serverA.getAgent('support').stream('My name is Ana.', { memory });

// Waits for that reply, then answers with the name
const reply = await serverB.getAgent('support').stream("What's my name?", { memory });
console.log(await reply.text);
```

**What else to know**

- You can send a message to a running reply, or stop it, from any server.
- While a reply waits for an approval, a new `stream()` call starts right away. The approval can still be answered.
- If a server crashes, the next message waits until the crash is noticed and is then answered. That takes about 15 seconds on the default engine and can take longer on the evented one.
- Calls with `readOnly` memory don't wait for the current reply.

**What you need**

A durable agent with its own `memory` on the default or evented engine, and PostgreSQL or LibSQL as the `storage` on `Mastra`, shared by all servers. Other agents and stores work as before. See [durable agents on shared storage](https://mastra.ai/docs/signals/running-across-processes#durable-agents-on-shared-storage).

**Upgrading**

Update all servers that share threads together: stop the old ones before the new ones take traffic. Servers on an older version don't see the replies of the new ones, so both could answer in the same thread.
