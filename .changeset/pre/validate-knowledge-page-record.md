---
'@mastra/core': minor
---

Added `validateKnowledgePageRecord` and `PageRecordInvalidError` to `@mastra/core/knowledge`. Server writers can validate page properties and resolve their schema binding without creating pages or requiring a path, and read `field` from a refused record to see which page field to fix.
