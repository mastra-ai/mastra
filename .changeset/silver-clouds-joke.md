---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
'@mastra/mongodb': patch
---

Fixed notifications being lost when the run they woke failed before the agent read them. If the woken run fails before the model finishes a step, the notification goes back in the delivery queue and is retried (up to the usual delivery attempt limit) instead of staying marked as delivered with nothing left to start a new run. The copy saved by the failed run is removed before the retry, so the thread holds one copy of the notification, with its latest content. A woken run that is canceled, for example by the user pressing Stop, is not retried; the notification stays in the thread and the agent reads it on its next turn.

Notification storage adapters now support a conditional update, so putting a notification back in the queue never overwrites one the agent has since marked as seen.
