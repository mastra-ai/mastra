---
'@mastra/memory': patch
---

Fixed `Memory.listThreads` waiting on the pending-branch lookup before reading the requested page. Both reads now run at the same time, removing the wait between them. Both queries are still issued.
