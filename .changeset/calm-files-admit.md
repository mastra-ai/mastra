---
'@mastra/libsql': minor
---

Added experimental thread admission support to LibSQL memory storage. `init()` adds a nullable `signalExecution` column to `mastra_threads`. Support is turned off for embedded replicas (`syncUrl`). Moving a thread to another resource is rejected while an admitted execution runs on it.
