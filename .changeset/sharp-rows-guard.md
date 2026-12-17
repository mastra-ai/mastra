---
'@mastra/pg': minor
---

Added experimental thread admission support to PostgreSQL memory storage. `init()` adds a nullable `signalExecution` column to `mastra_threads`, and `exportSchemas()` includes it. Support is turned off when a read replica is configured. Moving a thread to another resource is rejected while an admitted execution runs on it.
