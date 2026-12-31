---
'@mastra/memory': patch
---

`Memory.deleteThread` now also removes the thread's task list and goal from thread state, so they no longer outlive the deleted thread.
