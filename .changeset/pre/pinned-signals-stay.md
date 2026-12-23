---
'@mastra/core': patch
---

Fixed `sendSignal` and `sendMessage` with a `runId` reaching a different run when that run was active on another server. The message now resolves to `{ action: 'discard' }`. This applies to [durable agents on shared storage](https://mastra.ai/docs/signals/running-across-processes#durable-agents-on-shared-storage).
