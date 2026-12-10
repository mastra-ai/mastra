---
'@mastra/core': patch
---

Fixed notifications being lost when the run they woke failed before the agent read them. If the woken run fails before the model finishes a step, the notification goes back in the delivery queue and is retried (up to the usual delivery attempt limit) instead of staying marked as delivered with nothing left to start a new run. The retry reuses the original notification message, so the thread never holds two copies of it. A woken run that is canceled, for example by the user pressing Stop, is not retried; the notification stays in the thread and the agent reads it on its next turn. If a later turn, such as the user's reply, has already read the notification before the retry runs, it is not sent again.
