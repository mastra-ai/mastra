---
'@mastra/memory': patch
---

Resource-scoped observational memory now skips threads whose metadata has `isolatedMemory: true`. A sibling thread's observer no longer batches an isolated thread or its messages, so the isolated thread's observation cursor and indexed observations stay its own.
