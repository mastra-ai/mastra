---
'@mastra/core': patch
---

Knowledge no longer creates a run's Memory thread scope (`thread:$threadId` from `knowledgeMemoryScopes()`) when a write run starts; it is created by the first write into it. Every other held scope is still created at write-run start.
