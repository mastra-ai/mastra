---
'@mastra/clickhouse': patch
'@mastra/cloudflare': patch
---

Keep storage table maps compatible with Core's new Vault table names without requiring additional Cloudflare Workers KV bindings. Neither adapter implements Vault storage.
