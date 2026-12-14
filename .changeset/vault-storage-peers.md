---
'@mastra/libsql': patch
'@mastra/mongodb': patch
'@mastra/pg': patch
'@mastra/cloudflare': patch
'@mastra/clickhouse': patch
---

Require a Vault-capable `@mastra/core` for the LibSQL, MongoDB, and PostgreSQL adapters, and register the Vault tables in the Cloudflare KV and ClickHouse storage maps.
