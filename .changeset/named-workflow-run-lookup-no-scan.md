---
'@mastra/redis': patch
'@mastra/valkey': patch
---

Looking up a workflow run by ID with its workflow name now reads the run's key directly instead of scanning the whole keyspace, so these lookups no longer slow down as the database grows. Runs stored under older key formats are still found.
