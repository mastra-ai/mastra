---
'@mastra/factory': patch
'@mastra/core': patch
---

Approving a plan from a second process now resumes it. When another process holds the parked plan, the session waits for that process to save the run before offering the plan, so the answer can no longer arrive before the run can be resumed. The plan resumes once and carries on in Build mode.
