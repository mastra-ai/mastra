---
'@mastra/core': minor
---

Added `listScoresByTrace()` to the scores storage domain: a trace's scores whichever of its spans they were saved on, newest first and paged like `listScoresBySpan()`. The in-memory store implements it. Fixes [#32336](https://github.com/mastra-ai/mastra/issues/32336).
