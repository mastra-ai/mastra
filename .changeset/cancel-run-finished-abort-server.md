---
'@mastra/server': patch
---

Fixed the run abort endpoints so a caller can tell an already-finished run from one that has not registered yet. When the server can read the target run's record and confirm it already finished, `POST /agents/:agentId/runs/:runId/abort` and `POST /agents/:agentId/threads/abort` answer with an optional terminal marker:

```json
{ "aborted": false, "reason": "finished" }
```

`reason` is only present when the run is confirmed finished and still readable, and only after the usual ownership and thread checks pass. An acknowledged active abort still answers `{ "aborted": true }` (an unacknowledged one stays `{ "aborted": false }`), and an unknown or expired run on a non-durable agent that supports run-scoped cancellation still returns HTTP 404. A durable or thread abort whose finished record cannot be confirmed keeps the existing `{ "aborted": false }`, so callers keep their bounded retry. The field is additive and ignored by older clients.

Fixes #31985.
