---
'@mastra/core': patch
---

Fixed durable agents running two turns on the same thread at once. When a durable agent with the default or evented engine keeps its memory on PostgreSQL, on a LibSQL database file or remote database, or in the same `InMemoryStore` as Mastra with every pubsub staying in the process, a new turn on a thread now waits for the turn already running there, on any server that shares the storage, then reads its messages. Resumed approvals, signals and `abortThreadStream()` follow the same rule. Such runs store the signals sent to them, so a signal reaches the run from any server. Other agents and storage adapters keep using the thread lease. See [running across processes](https://mastra.ai/docs/signals/running-across-processes#durable-agents-on-postgresql).

A turn waits for another agent's run on the thread too, instead of failing. It runs while another agent's run is parked on an approval, and the approval stays answerable. After a server crash it recovers the crashed run through that run's own agent when `recovery.durableAgents` is `'auto'`, then runs; when the run can't be recovered on this server, or recovery is off, it takes the thread over. A waiting turn starts soon after the thread changes hands, also on a pubsub without leases such as Google Cloud Pub/Sub.
