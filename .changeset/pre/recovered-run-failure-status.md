---
'@mastra/core': patch
---

Fixed a durable agent run that fails after `recoverActiveRuns()` or `recoverAllDurableAgents()` restarts it never reporting the failure on its thread. Thread subscribers now see the run as failed, and the thread is free for new messages.
