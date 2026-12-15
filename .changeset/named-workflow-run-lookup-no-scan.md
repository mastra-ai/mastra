---
'@mastra/redis': patch
'@mastra/valkey': patch
---

Looking up a workflow run by ID with its workflow name now reads the run's key directly instead of scanning the whole keyspace when the run is stored under the current key format. Runs stored under older key formats, and runs that don't exist, still fall back to a scan.
