---
'@mastra/core': patch
---

The `knowledge_search` tool description no longer says how matching works. It used to say search was keyword-only unless the Knowledge it was created from had semantic search, which was wrong for hosts that list tools from one Knowledge and search through another with a vector index. The description and its `query` parameter now read the same either way and describe the query as a search term or short phrase.
