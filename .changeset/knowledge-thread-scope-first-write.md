---
'@mastra/core': patch
---

Added a `create: 'on-write'` option to Knowledge scope declarations. A write run creates held scopes of that type on the first write into them instead of when the run starts. `knowledgeMemoryScopes()` sets it on `thread:$threadId`, so threads that never write Knowledge no longer leave empty thread scopes. Every other held scope is still created when a write run starts.
