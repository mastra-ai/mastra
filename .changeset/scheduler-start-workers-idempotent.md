---
'@mastra/core': patch
---

Fixed repeated `startWorkers()` calls replacing an active scheduler with an unreachable instance, which allowed the original scheduler to keep claiming workflow occurrences after `stopWorkers()`. Worker startup now skips workers that are already running.

Fixes #31010.
