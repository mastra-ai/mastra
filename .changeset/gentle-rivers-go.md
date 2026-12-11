---
'@mastra/core': patch
---

Fixed a background task with no retries left running again after its worker crashed and another worker picked up its dispatch. It now fails, the same as when stale-task recovery finds it.
