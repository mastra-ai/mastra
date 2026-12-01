---
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/pg': patch
'@mastra/mysql': patch
'@mastra/mongodb': patch
---

Knowledge search now refuses a query word longer than 128 characters. The search throws `KnowledgeInvalidSearchError`, and the message names the limit. Before, a very long word was searched as given, and each store scanned page text for it, which took up to 0.75 s for a 32,000-character word. A search still uses its first 16 distinct words, so a query can't make a pattern longer than 2,048 characters in total.

The `knowledge_search` tool returns that message to the agent. Catch the error by `name`, since each store adapter bundles its own copy of the class.
