---
"@mastra/core": patch
---

Fixed a duplicate reply after background work finished during the same run. With a pubsub that keeps history, such as Redis Streams, the next message's `streamUntilIdle` stream could receive the earlier task's completion again and make an extra model call, saving two replies in one assistant message. The stream now only listens for new background task events.

Background task streams opened with existing tasks included now also report tasks that are already suspended, with their suspend payload.
