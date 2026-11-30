---
'@mastra/core': patch
---

Fixed agent runs that kept going after their conversation was deleted. Deleting the active thread with `session.thread.delete()` now stops the run on that thread and waits for it to stop before the thread is removed, so approving a tool call after the delete no longer runs the tool. Deleting a session with `deleteSession()` while its run waits for a tool approval or an answer to a question now ends that run when it runs in the same process, and the thread answers new messages when a session is opened on it again.
