---
'@mastra/core': patch
---

Fixed `resumeStream()`, `approveToolCall()` and `declineToolCall()` failing with `AGENT_RESUME_NO_SNAPSHOT_FOUND` for a run that was suspended before its agent became durable. The run now finishes on the engine that started it.
