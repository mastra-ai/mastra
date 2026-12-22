---
'@mastra/core': patch
---

Fixed `sendSignal` and `sendMessage` with a `runId` delivering into a different run when that run was active on another server. For durable agents that use `Memory` on PostgreSQL storage, the message now resolves to `{ action: 'discard' }`, as it does on the server that runs the turn.
