---
'@mastra/core': minor
---

Added `Knowledge.searchPages()` for host applications to search pages and notes with keyword and semantic ranking. Configure a vector store and embedder to enable semantic matches; without them, results remain keyword-only. Semantic search failures fall back to keyword results.

Previously, hosts used keyword-only explorer search:

```ts
const hits = await searchKnowledgeExplorerPages(await knowledge.getStorage(), {
  query: 'reimbursement',
  read,
});
```

Hosts can now use the instance's semantic configuration:

```ts
const hits = await knowledge.searchPages({ query: 'reimbursement', read });
```
