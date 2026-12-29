---
'@mastra/mssql': patch
'@mastra/mysql': patch
'@mastra/mongodb': patch
'@mastra/spanner': patch
'@mastra/oracledb': patch
'@mastra/dsql': patch
'@mastra/dynamodb': patch
'@mastra/upstash': patch
---

Fixed lost results in evented workflows that run a `foreach` with `concurrency` above 1 on storage v1. When items finished at the same time, one item's result could overwrite another's, and the run could wait forever for the missing items. Each finished item now keeps its result, as on `@mastra/pg` and `@mastra/libsql`.
