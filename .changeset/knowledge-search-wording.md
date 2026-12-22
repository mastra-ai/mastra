---
'@mastra/core': patch
---

Fixed the `knowledge_search` tool description telling agents that search was keyword-only when results were also ranked by meaning. The description now reads the same whether or not semantic search is set up, and it notes that paged search can return fewer items than an unpaged search.
