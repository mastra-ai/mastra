---
'@mastra/core': minor
'@mastra/libsql': patch
'@mastra/mongodb': patch
'@mastra/pg': patch
---

Recover Enterprise Vault bindings across replicas with `vault.getBinding()` and the original trusted scope, principal, target, and delivery settings. Persistent adapters now store binding state separately from short-lived sessions. Recreate pre-existing bindings before switching traffic to the new proxy.
