---
'@mastra/core': patch
---

Fixed notifications being lost when the run they woke failed before the agent read them. If the woken run fails before the model finishes a step, and the notification storage supports conditional updates (all built-in stores do), the notification goes back in the delivery queue and is retried (up to the usual delivery attempt limit) instead of staying marked as delivered with nothing left to start a new run. The retry sends the notification's current content, so an update that arrived while it was waiting is what the agent reads, and an unchanged retry replaces the copy saved by the failed wake instead of adding another. Retries of cross-agent messages to a claimed thread also start a new run instead of being treated as duplicates of the failed one. A woken run that is canceled, for example by the user pressing Stop, is not retried; the notification stays in the thread and the agent reads it on its next turn.
