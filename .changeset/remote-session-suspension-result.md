---
'@mastra/code-sdk': patch
---

`respondToToolSuspension()` on a remote Factory session now resolves to `{ accepted: true }` once the server takes the answer, matching the local session's result type.
