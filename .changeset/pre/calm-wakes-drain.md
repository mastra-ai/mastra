---
'@mastra/core': patch
---

Fixed a message being lost when `mastra.shutdown()` starts while `sendSignal()` is still waking a durable agent. Shutdown now waits for the message to be answered, up to `drainTimeout`. This applies to [durable agents on shared storage](https://mastra.ai/docs/signals/running-across-processes#durable-agents-on-shared-storage). See [#31622](https://github.com/mastra-ai/mastra/issues/31622).
