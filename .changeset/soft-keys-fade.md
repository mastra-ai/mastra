---
'@mastra/cloudflare': patch
---

Deprecated Cloudflare KV storage (`CloudflareKVStorage`). It still works, but it doesn't support evented workflows, and durable agents on several servers can't hold a thread in storage or reject writes from a server that lost a run. Use `@mastra/pg` or `@mastra/libsql` instead. `CloudflareDOStorage` is not deprecated.
