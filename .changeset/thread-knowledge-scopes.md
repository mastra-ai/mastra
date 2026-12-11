---
'@mastra/core': minor
'@mastra/server': patch
---

Added host-set Knowledge scopes on threads. A run now holds the declared Knowledge scopes stored in the thread's `mastra__knowledgeScopes` metadata, for regular and durable runs alike. Set the key from host code, for example with `memory.updateThread`.

- Only the run's own thread counts, and only when the run's resource owns that thread.
- Values that are not declared run scopes (including template child scopes), or that name a resource, thread, agent or org identity, are dropped. Each rejected reason produces at most one warning per lookup, without logging rejected values.
- Clients cannot set the key: thread create, update and clone requests drop it, and so does `memory.thread.metadata` passed to an agent run.
- Behind a registered server that does not reserve the key (`reservesThreadKnowledgeScopes`), stored thread scopes are ignored.
