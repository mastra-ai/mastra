---
'@mastra/core': patch
---

Added a `create: 'on-write'` option to Knowledge scope declarations. A write run creates held scopes of that type on the first write run that references them instead of when the run starts, when the scope's declaration, and any concrete-address declaration of it, set nothing besides `access`, `belongsTo`, `create` and `pinnedContextPriority`, and `access` grants `self` the `owner` role; otherwise they are still created at start. `knowledgeMemoryScopes()` sets it on `thread:$threadId`, so threads that never write Knowledge no longer leave empty thread scopes. Every other held scope is still created when a write run starts.
