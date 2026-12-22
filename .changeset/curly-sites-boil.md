---
'@mastra/core': patch
---

Fixed durable agents losing replay history when `streamUntilIdle` finishes. Runs started by a durable `streamUntilIdle`, including the run that handles a background task's result, can now be reconnected to with `observe()` after they finish instead of returning "Run not found".
