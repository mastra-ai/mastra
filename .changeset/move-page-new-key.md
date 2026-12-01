---
'@mastra/core': minor
'@mastra/pg': patch
'@mastra/libsql': patch
---

Added `key` to Knowledge `movePage` and to batched `move` writes, so a move can also rename a page's key. The new key is checked like a created page's key and must be free among the new siblings. Descendants keep their own keys, so their key paths follow the page. Stores that support it report `supportsPageRekey`; `@mastra/pg`, `@mastra/libsql` and the in-memory store do.

```ts
await storage.movePage({ id: guideId, expectedVersion: 1, parentId: docsId, key: 'tutorial', provenance });
// docs/guide/step now resolves at docs/tutorial/step
```
