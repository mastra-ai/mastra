---
'@mastra/pg': minor
'@mastra/libsql': minor
---

Knowledge sequence reads now hide items of a type a reader has no role on under the scope's `itemTypeAccess`. Item lists, search, single-item reads, item counts and item links all leave them out.
