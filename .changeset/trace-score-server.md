---
'@mastra/server': minor
---

Added `GET /observability/traces/:traceId/scores/:scoreId`: one of a trace's scores by ID, whichever of its spans it was saved on. The response is `{ score }`, `null` when the trace has no score with that ID. `GET /observability/capabilities` reports it as `traceScoreById: true`.
