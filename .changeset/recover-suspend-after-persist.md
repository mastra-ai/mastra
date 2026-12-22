---
'@mastra/core': patch
---

Fixed recovered durable agent runs announcing a suspension before it was saved. Answering a question right after a crash recovery no longer fails because the suspended run can't be found.
