---
'@mastra/pg': patch
---

Fixed `PgVector.createIndex` rerunning its full create path on every call when `metadataIndexes` is passed. Once the index already existed (for example after a restart), the cached entry was stored without the metadata indexes, so later calls never matched it. Repeat calls with `metadataIndexes`, such as semantic recall on every turn, are now served from the cache.
