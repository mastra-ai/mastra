---
'@mastra/redis': patch
'@mastra/valkey': patch
---

Improved workflow-run lookups by ID and workflow name. When the run uses the current key format, the lookup reads its key directly instead of scanning the keyspace, so it no longer slows down as the database grows. Runs stored in older key formats and runs that don't exist still require a scan.
