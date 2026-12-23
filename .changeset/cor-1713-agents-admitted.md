---
'@mastra/core': minor
---

Fixed durable agents answering two messages on one thread at the same time when several servers share a database.

- A new message waits for the current answer, on any server. The agent then reads that answer before it replies.
- While a run waits for an approval, a new `stream()` call can start. The approval can still be answered.
- After a server crash, the next run recovers the crashed one first when `recovery.durableAgents` is `'auto'`. Otherwise it takes over the thread.
- Signals and `abortThreadStream()` reach the current run on any server.
- A queued message is answered once.
- Runs with `memory.options.readOnly` run beside the thread's current run.

**Upgrade every server first.** All servers that share threads must run this version. Older servers only check the thread's lease, so an old and a new server can answer on the same thread at the same time. Stop the old servers before the new ones take traffic, instead of using a rolling deploy.

This applies to durable agents on the default or evented engine, with PostgreSQL, LibSQL or a shared `InMemoryStore`. Other agents and stores work as before. See [durable agents on shared storage](https://mastra.ai/docs/signals/running-across-processes#durable-agents-on-shared-storage).
