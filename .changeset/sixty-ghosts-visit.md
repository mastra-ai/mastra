---
'@mastra/server': minor
---

Added `scoreFailures` to the response of `POST /datasets/:datasetId/experiments/:experimentId/results`. It lists the scores that could not be saved, with the reason for each. The result row is saved either way.

```json
{
  "id": "result-1",
  "itemId": "item-1",
  "output": "answer",
  "scoreFailures": [{ "scorerId": "accuracy", "error": "Scores storage domain is not available" }]
}
```
