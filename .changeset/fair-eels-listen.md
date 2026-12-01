---
'@mastra/cloudflare-d1': patch
'@mastra/cloudflare': patch
---

Accept long table prefixes in Cloudflare D1 and Durable Objects storage. Table names longer than PostgreSQL's 63-character identifier limit, such as the workflow run-ownership table, are now accepted because SQLite has no such limit.

Fixes #31866.
