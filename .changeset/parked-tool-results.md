---
'@mastra/core': patch
---

Keep a completed tool result when another turn pauses for approval and saves an older copy of the thread. If storage cannot verify a pending call in history, skip that row and still save the turn's own messages.
