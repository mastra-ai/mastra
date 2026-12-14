---
'@mastra/server': minor
---

Added `GET /observability/traces/:traceId/scores`: a trace's scores whichever of its spans they were saved on, paged with `page` and `perPage` like the span route. Fixes [#32336](https://github.com/mastra-ai/mastra/issues/32336).
