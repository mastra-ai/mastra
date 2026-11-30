---
'@mastra/core': patch
---

Fixed agent runs that kept going after their conversation was deleted. Deleting the active thread with `session.thread.delete()` now asks the run on that thread to stop and waits up to five seconds for it to end before removing the thread, so approving a tool call after the delete no longer runs the tool. Deleting a session with `controller.deleteSession()` while its run waits for a tool approval or an answer to a question now ends that run when it runs in the same process. Opening a session on that thread again and sending a message gets a reply. Both deletes give up waiting after five seconds, and a run that has not stopped by then is left as it was before this fix.
