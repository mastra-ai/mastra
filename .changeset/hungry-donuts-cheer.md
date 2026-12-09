---
'@mastra/pg': patch
---

Saving messages no longer reads each thread before opening its transaction. A missing thread still fails with the same error, now raised when the transaction locks the thread, so every save is one database round trip shorter.
