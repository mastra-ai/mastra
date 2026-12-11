---
'@mastra/core': minor
'@mastra/server': patch
---

Added host-set Knowledge scopes on threads. A run now holds the declared Knowledge scopes stored in the thread's `mastra__knowledgeScopes` metadata, for regular and durable runs alike. Values that are not declared scopes, or that name a resource, thread, agent or org identity, are dropped and logged as a warning with the reason. Thread create, update and clone requests from clients can no longer set that key.
