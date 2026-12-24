---
'@mastra/core': patch
---

Fixed a workflow run losing its in-memory state early when another workflow and run ID pair joined to the same text, such as `a:b` with `c` and `a` with `b:c`.
