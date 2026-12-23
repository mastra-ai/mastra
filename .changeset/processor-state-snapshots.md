---
'@mastra/core': patch
---

Fixed memory growing with the square of the step count when an agent with output processors delegates to sub-agents. The `streamParts` history that output processors receive no longer keeps the model requests, message history and earlier steps carried by agent `step-start`, `step-finish` and `finish` chunks. The current `part` still has them. Fixes #32395.
