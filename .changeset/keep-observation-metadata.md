---
'@mastra/memory': patch
---

Observational Memory now uses the store's metadata update callback when saving observations, buffering, or activating a buffer. Thread-scoped working memory now updates only its own field through the same callback. This keeps a concurrent observation cursor or other thread metadata changes on stores with atomic metadata updates.
