---
'@mastra/memory': patch
---

Fixed `Memory.listThreads` waiting on the pending-branch lookup before reading the requested page. Both reads now run at the same time, so listing threads takes one round trip instead of two when no branch is being created.
