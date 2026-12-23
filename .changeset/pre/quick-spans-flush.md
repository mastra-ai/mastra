---
'@mastra/pg': patch
---

Improved tracing write speed on PostgreSQL with the `batch-with-updates` strategy. Span updates from one flush now reach the database in a few statements instead of one statement per span, so a flush of 1,000 spans no longer makes 1,000 round trips.
