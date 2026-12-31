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

Fixed two simultaneous first `updateResource` calls for the same resource failing or losing one update.
