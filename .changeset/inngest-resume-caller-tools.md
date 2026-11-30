---
'@mastra/inngest': patch
---

Fixed an Inngest durable agent approval running with the starting caller's tools when it resumes in the same process. A resume now rebuilds the paused tool call's tools for the resuming caller on every resume, drops tools only the starting caller had, and rejects the resume (leaving the run waiting for approval) when the caller's tools cannot be built, matching `DurableAgent.resume`.
