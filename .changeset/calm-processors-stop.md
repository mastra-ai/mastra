---
'@mastra/core': patch
---

Fixed durable agents reporting caller cancellations as guardrail stops or observation failures during input processing. The stream now reports the cancellation reason and calls `onAbort`.
