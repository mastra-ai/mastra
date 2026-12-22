---
'@mastra/core': patch
---

Fixed runs recovered after `mastra.shutdown()` calling the model again instead of continuing the tool call that was interrupted. This happened with the in-memory store, where a saved run lost track of its active step when that step was aborted.
