---
'@mastra/core': patch
---

Fixed the in-memory storage reordering a conversation when a message was saved again, and letting a late write replace a newer workflow run with the same id.
