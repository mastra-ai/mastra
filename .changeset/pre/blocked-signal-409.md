---
'@mastra/server': patch
---

Signal, send-message and queue routes now answer 409 with `{ accepted: false, reason, runId }` when the runtime blocks the signal, instead of 200 `{ accepted: true }`.
