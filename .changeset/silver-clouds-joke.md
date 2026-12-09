---
'@mastra/core': patch
---

Fixed notifications being lost when the run they woke failed before the agent read them. If the woken run errors or is aborted before the model finishes a step, the notification goes back in the delivery queue and is retried (up to the usual delivery attempt limit) instead of staying marked as delivered with nothing left to start a new run. The retry reuses the original notification message, so the thread never holds two copies of it.
