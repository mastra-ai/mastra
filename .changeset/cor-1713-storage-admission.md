---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Added an optional memory storage method, `tryAdmitSignalRun`, that records one run at a time as a thread's run, and an optional run fence on pending signal claims and closes. The Postgres, LibSQL and in-memory stores implement it. Postgres and LibSQL do it in one transaction, so it holds for every server on the same database. Stores that do not implement it behave as before.
