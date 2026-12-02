---
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/pg': patch
'@mastra/mysql': patch
'@mastra/mongodb': patch
'@mastra/server': patch
---

Knowledge search now refuses a query that has any word longer than 128 characters, wherever the word is in the query. The search throws `KnowledgeInvalidSearchError`, and the message names the limit. Length counts code points as typed, so a decomposed character such as `e` plus a combining accent counts as two. Before, a very long word was searched as given, and each store scanned page text for it, which took up to 0.75 s for a 32,000-character word. A search still uses its first 16 distinct words as its keyword terms, so those terms total at most 2,048 characters as typed, or 4,096 code points after lowercasing, because some characters, such as `İ`, become two. The whole query is not capped: page-name ranking still compares each page's name with the entire normalized query, words after the 16th included.

The `knowledge_search` tool returns that message to the agent, and the Knowledge search route answers HTTP 400 with it instead of 500. Catch the error by `name`, since each store adapter bundles its own copy of the class.
