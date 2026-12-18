---
'@mastra/server': minor
---

Added an optional `status` body to `POST /datasets/:datasetId/experiments/:experimentId/finalize`. Send `{ "status": "failed" }` to record a run that failed or was cancelled as `failed`. An empty body or no body still records `completed`, so existing clients are unaffected.
