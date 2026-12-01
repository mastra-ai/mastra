---
'@mastra/server': patch
---

Fixed the run abort endpoints so a caller can tell an already-finished run from one that has not registered yet. When the server can read the target run's record and confirm it already finished, `POST /agents/:agentId/runs/:runId/abort` and `POST /agents/:agentId/threads/abort` answer with an optional terminal marker:

```json
{ "aborted": false, "reason": "finished" }
```

`reason` is only present when the run is confirmed finished and still readable, and only after the usual ownership and thread checks pass. Every other response stays `{ "aborted": false }`, so unknown, unverified, suspended, or remotely-executing runs keep their existing behavior. The field is additive and ignored by older clients.

Fixes #31985.
