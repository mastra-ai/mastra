---
'@mastra/core': patch
---

Shortened the warning shown when `new Mastra()` has no `storage`. It now says in-memory storage is fine for local development, links to the storage docs for production, and explains how to opt in and hide the warning by passing `storage: new InMemoryStore()` from `@mastra/core/storage`.
