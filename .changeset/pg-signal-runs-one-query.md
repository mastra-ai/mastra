---
'@mastra/pg': patch
---

Postgres storage answers `getSignalRuns()` in one query, however many threads it is asked about.
