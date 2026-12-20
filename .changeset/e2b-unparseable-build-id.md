---
'@mastra/e2b': patch
---

Treat build IDs that are not in E2B's composite format as unknown so Factories switching sandbox providers can start replacement builds instead of failing on the stale ID.
