---
'@mastra/core': patch
---

Fixed stopping a thread canceling a pending approval instead of the running reply. When a turn paused for an approval and a turn on another server then took over the thread, a stop sent to the first server canceled the approval and let the new reply go on. The stop now reaches the running reply, and the approval can still be answered. This applies to durable agents that coordinate threads through memory storage.
