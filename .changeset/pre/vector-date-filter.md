---
'@mastra/duckdb': patch
'@mastra/qdrant': patch
'@mastra/opensearch': patch
'@mastra/elasticsearch': patch
---

Fixed `deleteVectors` and `updateVector` changing every vector in an index when the filter was a plain `Date`, such as `{ createdAt: new Date('2024-01-01') }`. A plain `Date` now matches vectors with that exact date, in queries as well.

Deletes and updates now throw if the filter has no effective conditions, for example `{ $and: [] }`, instead of applying to the whole index.
