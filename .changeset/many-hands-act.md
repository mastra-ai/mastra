---
'@mastra/client-js': minor
---

`client.finalizeExperiment()` accepts `status: 'failed'` to record a failed run instead of a completed one. Servers on an older `@mastra/core` ignore it.
