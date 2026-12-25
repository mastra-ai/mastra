---
'@mastra/code-sdk': patch
---

`respondToToolSuspension()` on a remote Factory session now resolves to the same result type as a local session: `{ accepted: true }` once the server takes the answer, or `{ accepted: false, reason: 'no_pending_suspension' }` when the server refuses it because the call is no longer pending or another response already claimed it.
