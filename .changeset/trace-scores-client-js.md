---
'@mastra/client-js': minor
---

Added `listScoresByTrace({ traceId, page, perPage })`: a trace's scores whichever of its spans they were saved on. `listScoresBySpan()` is unchanged. Fixes [#32336](https://github.com/mastra-ai/mastra/issues/32336).
