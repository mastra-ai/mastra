---
'@mastra/clickhouse': patch
'@mastra/cloudflare': patch
'@mastra/oracledb': patch
---

Fixed workflow runs losing their `resourceId` when they were saved again without one.
