---
'@mastra/core': patch
---

Fixed a durable agent with `autoResumeSuspendedTools` never replying when the server that asked the user a question had stopped, for example after a deploy. `sendMessage()` and `queueMessage()` from another server that followed the thread now start the run that answers. This applies to [durable agents on shared storage](https://mastra.ai/docs/signals/running-across-processes#durable-agents-on-shared-storage).
