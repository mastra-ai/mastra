---
'@mastra/core': patch
---

Knowledge scope deletion now works on stores that can't hold a transaction for the caller. `KnowledgeStorage` adds `deleteScopeChunk`, which deletes one chunk of a scope's pages and notes under the scope deletion lock and rechecks each page first. Stores with transactions run it as before; a hosted store runs it where its data lives.
