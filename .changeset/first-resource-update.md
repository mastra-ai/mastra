---
'@mastra/pg': patch
'@mastra/libsql': patch
'@mastra/turso': patch
'@mastra/mysql': patch
'@mastra/mssql': patch
'@mastra/mongodb': patch
---

Fixed the first `updateResource` calls for a resource when two of them run at the same time, for example one that saves metadata and one that saves working memory. One of them could fail or be lost. Both are now stored.
