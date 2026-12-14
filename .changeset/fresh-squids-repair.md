---
'@mastra/core': patch
---

Improved experiment runs against slow or remote storage. Items no longer wait for progress updates to be saved, and the runner reads dataset items in pages of 250, so large datasets stay within request size and timeout limits.
