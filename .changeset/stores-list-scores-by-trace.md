---
'@mastra/clickhouse': patch
'@mastra/cloudflare': patch
'@mastra/cloudflare-d1': patch
'@mastra/dsql': patch
'@mastra/dynamodb': patch
'@mastra/elasticsearch': patch
'@mastra/lance': patch
'@mastra/libsql': patch
'@mastra/mongodb': patch
'@mastra/mssql': patch
'@mastra/mysql': patch
'@mastra/oracledb': patch
'@mastra/pg': patch
'@mastra/redis': patch
'@mastra/spanner': patch
'@mastra/upstash': patch
'@mastra/valkey': patch
---

Added `listScoresByTrace` so Studio's trace Scores popover can list scores saved on nested spans. Fixes [#32336](https://github.com/mastra-ai/mastra/issues/32336)
