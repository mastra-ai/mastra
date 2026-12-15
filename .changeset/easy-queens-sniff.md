---
'@mastra/core': patch
---

Exported `validateDatasetItemPayloadSerialization` from `@mastra/core/storage`, so custom datasets storage can reject payloads that wouldn't survive storage before sending them.
