---
'@mastra/pg': patch
---

Saving messages no longer reads each of its threads before opening the transaction, which saves one database round trip per thread in the save. A missing thread still fails with the same error, now raised when the transaction locks the thread.
