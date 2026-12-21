---
'@mastra/core': patch
---

Fixed durable agents running two turns on the same thread at once. When a durable agent with the default or evented engine keeps its memory on PostgreSQL, on a LibSQL database file or remote database, or in the same `InMemoryStore` as Mastra with every pubsub staying in the process, a new turn on a thread now waits for the turn already running there, on any server that shares the storage, then reads its messages. Resumed approvals, signals and `abortThreadStream()` follow the same rule. Such runs store the signals sent to them, so a signal reaches the run from any server. Other agents and storage adapters keep using the thread lease. See [running across processes](https://mastra.ai/docs/signals/running-across-processes#durable-agents-on-postgresql).
