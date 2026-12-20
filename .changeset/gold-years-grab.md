---
'@mastra/core': patch
---

Fixed durable agents running two turns on the same thread at once when Mastra instances in one process share an `InMemoryStore`. When a durable agent with the default or evented engine keeps its memory in the same `InMemoryStore` as Mastra, and Mastra's pubsub, the agent's pubsub and its `durable.pubsub` stay in the process (as the default pubsub does), a new turn on a thread waits for the turn already running there, then reads its messages. See [running across processes](https://mastra.ai/docs/signals/running-across-processes#durable-agents-on-postgresql).
