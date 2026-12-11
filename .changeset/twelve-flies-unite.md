---
'@mastra/server': patch
---

`POST /datasets/:datasetId/experiments/:experimentId/finalize` accepts `{ status: 'failed' }` to record a failed run. Requests with no body or an empty body still finalize as completed.
