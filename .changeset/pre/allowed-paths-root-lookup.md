---
'@mastra/core': patch
---

Fixed slow file operations in `LocalFilesystem` when many `allowedPaths` are set, for example one per workspace skill. Reads and other operations inside an allowed path no longer compare the path with every allowed path.
