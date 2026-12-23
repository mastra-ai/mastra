---
'@mastra/core': patch
---

Fixed workflow runs losing their final status when `cancel()` races with the run. A run that finishes while it is being canceled keeps its `success` or `failed` status, and a canceled run on the evented engine is no longer set back to `suspended` by a step that suspends at the same time.
