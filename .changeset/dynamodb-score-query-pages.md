---
'@mastra/dynamodb': patch
---

Fixed `listScoresBySpan()` dropping scores when a span's scores are larger than one DynamoDB query page (1 MB).
