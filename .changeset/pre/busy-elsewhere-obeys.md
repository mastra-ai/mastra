---
'@mastra/core': patch
---

Fixed `sendSignal` and `sendMessage` ignoring `ifActive: { behavior: 'persist' }` and `'discard'` when the thread's run is on another server. The message is now saved or dropped as requested. This applies to [durable agents on shared storage](https://mastra.ai/docs/signals/running-across-processes#durable-agents-on-shared-storage).
