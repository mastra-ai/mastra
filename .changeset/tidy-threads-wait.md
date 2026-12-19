---
'@mastra/core': patch
---

Fixed durable agents running two turns on the same thread at once across servers. When a durable agent with the default or evented engine uses `Memory` on PostgreSQL storage, a new turn on a thread now waits for the turn already running there on any server, then reads its messages. This also applies to resumed approvals, signals and `abortThreadStream()` from a server that never saw the run. Other agents and storage adapters behave as before. See [running across processes](https://mastra.ai/docs/signals/running-across-processes#durable-agents-on-postgresql).

A signal sent with `ifIdle: { behavior: 'wake' }` while the agent's own run is parked on an approval starts a new turn, and the approval stays answerable. The approved run continues from the context it saved when it parked.

A durable agent run admitted to its thread this way now stores the signals sent to it in PostgreSQL on the default engine too, as on the evented engine. A signal reaches that run from any server, including one whose PubSub doesn't reach it, and a message sent to a run waiting on an approval from the server that parked it is taken when any server resumes it, unless a new turn on the thread takes it first (#30797). `accepted` rejects when reading the thread's run from storage fails.

On the evented engine, a thread is no longer held forever by a turn that failed after its outcome could not be published: the next turn settles the failed turn from what it saved, without repeating the messages that turn already took, and recovery no longer restarts that failed turn.
