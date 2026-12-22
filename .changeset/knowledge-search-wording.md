---
'@mastra/core': patch
---

The `knowledge_search` tool description now reads the same whether or not the Knowledge it was created from has semantic search, and says matching by meaning applies when semantic search is set up. Hosts that list tools from one Knowledge and search through another with a vector index no longer tell agents that search is keyword-only.
