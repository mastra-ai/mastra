---
'@mastra/core': patch
---

Added the internal code that lets a durable agent wait for its turn on a thread through memory storage instead of a lease. It also decides what happens when the run on the thread is paused, finished or crashed. No agent uses it yet, so nothing changes.
