---
'@mastra/core': patch
---

Fixed an empty `pending` workflow row being left in storage when two processes resumed the same suspended durable agent run at once. The resume that loses now rejects with `AGENT_RESUME_NO_SNAPSHOT_FOUND` if the run has already finished.
