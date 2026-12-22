---
'@mastra/core': patch
---

Fixed `observe()` returning "Run not found" for a finished durable run when another server process ran its steps and each process has its own in-memory cache. The process that produced the run's output now records who may replay it alongside that output, so readers on that process can reconnect after the run finishes. Deployments sharing one cache (for example Redis) were not affected.
