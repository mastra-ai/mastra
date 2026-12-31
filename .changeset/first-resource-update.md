---
'@mastra/pg': patch
'@mastra/libsql': patch
'@mastra/turso': patch
'@mastra/mysql': patch
'@mastra/mssql': patch
'@mastra/mongodb': patch
'@mastra/cloudflare': patch
'@mastra/cloudflare-d1': patch
---

Fixed the first `updateResource` calls for a resource when two of them run at the same time, for example from two processes. One of them could fail or be lost. Both are now stored. In `@mastra/cloudflare` this applies to the Durable Objects storage, not to KV.
