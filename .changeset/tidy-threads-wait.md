---
'@mastra/core': patch
---

Fixed durable agents running two turns on the same thread at once across servers. When a durable agent with the default or evented engine uses `Memory` on PostgreSQL storage, a new turn on a thread now waits for the turn already running there on any server, then reads its messages. This also applies to resumed approvals, signals and `abortThreadStream()` from a server that never saw the run. Other agents and storage adapters behave as before. See [running across processes](https://mastra.ai/docs/signals/running-across-processes#durable-agents-on-postgresql).

A signal sent with `ifIdle: { behavior: 'wake' }` while the agent's own run is parked on an approval starts a new turn, and the approval stays answerable.

A durable agent run admitted to its thread this way now stores the signals sent to it in PostgreSQL on the default engine too, as on the evented engine, so a signal reaches that run from any server.
