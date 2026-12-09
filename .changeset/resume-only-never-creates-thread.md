---
'@mastra/core': patch
---

`AgentController.createSession({ resumeOnly: true })` no longer creates the thread it resumes onto when that thread was deleted after the resume was checked, or when a live session is asked to resume onto a thread that doesn't exist. It throws `SessionNotStartedError` instead, as it does for a session that was never started.
