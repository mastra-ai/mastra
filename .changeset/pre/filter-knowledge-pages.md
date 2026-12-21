---
'@mastra/core': minor
'@mastra/platform': minor
'@mastra/pg': minor
'@mastra/libsql': minor
'@mastra/mysql': minor
'@mastra/mongodb': minor
---

Filter Knowledge pages by exact top-level `properties` in `listPages` and `searchPages`. Use an empty query to match properties alone. This search requires both values:

```ts
await knowledge.searchPages({ query: '', read: 'all', properties: { status: 'open', threadId: 't1' } });
```

The `knowledge_search` tool accepts `pageProperties` separately from its sequence item `properties` filter.
