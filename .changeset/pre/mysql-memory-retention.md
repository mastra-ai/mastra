---
'@mastra/mysql': patch
---

`storage.prune()` on `MySQLStore` now applies `retention.memory.threads`, `messages` and `resources` policies. Previously only `runFences` was pruned and the other memory policies were silently ignored, unlike `@mastra/pg` and `@mastra/libsql`.
