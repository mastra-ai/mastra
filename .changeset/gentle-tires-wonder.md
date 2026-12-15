---
'@mastra/core': patch
---

Fixed aborting a durable or evented agent run that already finished reporting that it stopped the run. A finished run stays readable by run ID until its cleanup window closes, and during that window `abortRunStream(runId)` now returns `false` and `POST /api/agents/:agentId/runs/:runId/abort` returns `{ aborted: false, reason: 'finished' }`, as they do for a finished regular agent run.
