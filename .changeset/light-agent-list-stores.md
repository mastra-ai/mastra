---
'@mastra/pg': patch
'@mastra/libsql': patch
---

Batched the latest-version reads `listResolved()` performs when it resolves each listed agent with its latest version: one query for the whole page instead of one per agent.
