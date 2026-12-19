---
'@mastra/pg': patch
'@mastra/libsql': patch
---

Fixed a `Date` given directly as a metadata filter value (`{ createdAt: date }`) being silently dropped from `PgVector` and `LibSQLVector` filters. It is now matched the same way as other direct values, so queries and `deleteFilter` are restricted by the date.
