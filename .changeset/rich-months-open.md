---
'@mastra/core': patch
---

Fixed approving a durable agent's tool call again after its resumed run was aborted from another process. The approval now reports that the run was aborted instead of failing with `AGENT_RESUME_ALREADY_CLAIMED`.
