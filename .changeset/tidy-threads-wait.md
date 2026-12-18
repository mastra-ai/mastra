---
'@mastra/core': patch
---

Fixed durable agents running two turns on the same thread at once across servers. When a durable agent with the default or evented engine uses `Memory` on PostgreSQL storage, a new turn on a thread now waits for the turn already running there on any server, then reads its messages. This also applies to resumed approvals, signals and `abortThreadStream()` from a server that never saw the run. Other agents and storage adapters behave as before. See [running across processes](https://mastra.ai/docs/signals/running-across-processes#durable-agents-on-postgresql).

A signal sent with `ifIdle: { behavior: 'wake' }` while the agent's own run is parked on an approval starts a new turn, and the approval stays answerable. The approved run continues from the context it saved when it parked.

A signal no longer reports a delivery that didn't happen. `accepted` rejects when reading the thread's run from storage fails or publishing the signal to it fails, and resolves to `blocked` when that run is on a server the sender's PubSub doesn't reach.
