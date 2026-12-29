---
'@mastra/cloudflare': patch
---

Deprecated Cloudflare KV storage (`CloudflareKVStorage`). It still works, but it doesn't support evented workflows, canceling a suspended workflow run doesn't store the canceled status, and durable agents on several servers can't hold a thread in storage or reject writes from a server that lost a run. Use `CloudflareDOStorage`, `@mastra/cloudflare-d1`, `@mastra/pg`, or `@mastra/libsql` instead. For evented workflows and agents, use storage that supports them, such as `@mastra/pg`.
