---
'@mastra/memory': patch
---

Observational Memory now uses the store's metadata update callback when saving observations, buffering, or activating a buffer. This keeps concurrent changes to other thread metadata fields on stores with atomic metadata updates.
