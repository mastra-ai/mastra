---
'@mastra/core': minor
'@mastra/platform': minor
'@mastra/pg': minor
'@mastra/libsql': minor
'@mastra/mysql': minor
'@mastra/mongodb': minor
---

Filter Knowledge pages by exact top-level `properties` in `listPages` and `searchPages`. For example, `{ status: 'open', threadId: 't1' }` requires both values. Search with an empty query to match properties alone. The `knowledge_search` tool accepts `pageProperties` separately from its sequence item `properties` filter.
