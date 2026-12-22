---
'@mastra/core': patch
---

Fixed stopping a thread canceling a pending approval instead of the running reply. When a turn paused for an approval and a turn on another server then took over the thread, a stop sent to the first server canceled the approval and let the new reply go on. The stop now reaches the running reply, and the approval can still be answered. This applies to durable agents that coordinate threads through memory storage.

While a turn is paused for an approval on the server you call, `abortThreadStream()` and a thread subscription's `abort()` now return `false` and stop the right run in the background, because they have to look it up first.
