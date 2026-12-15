---
'@mastra/core': patch
---

Fixed DurableAgent and evented agents ending the run when a model step returned tool calls with finish reason `stop`. They now run the tools and ask the model again with the results, like `Agent`, so the user gets an answer. Steps that finish with `error`, `length` or `content-filter` still end the run.
