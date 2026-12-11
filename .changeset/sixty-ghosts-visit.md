---
'@mastra/server': minor
---

Added `scoreErrors` to the response of `POST /datasets/:datasetId/experiments/:experimentId/results`. It lists the scores that could not be saved, with the reason for each. The result row is saved either way.
