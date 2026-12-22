---
'@mastra/core': patch
---

Durable and evented agents now reject a call that names a memory thread but no resource, the same way regular agents do. Previously the run went ahead without loading the conversation and saved the turn under a resource named after the thread id.
