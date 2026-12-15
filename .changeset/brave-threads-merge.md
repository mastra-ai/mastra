---
'@mastra/core': patch
---

Durable and evented agents now merge the metadata a call passes with its memory thread into the stored thread, the same way regular agents do. Previously they kept the stored metadata and dropped the call's.
