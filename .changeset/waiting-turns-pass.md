---
'@mastra/core': patch
---

Fixed `stream()` on a durable agent waiting until an approval was answered when the thread's running turn asked for that approval while the new turn was already waiting. The new turn now starts as soon as the running turn pauses, and the approval can still be answered afterwards. This applies to durable agents that coordinate threads through memory storage.
