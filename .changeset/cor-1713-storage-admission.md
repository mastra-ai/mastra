---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Added an optional memory storage method, `tryAdmitSignalRun`, that lets only one run at a time have a thread, on every server that shares the database. The PostgreSQL, LibSQL and in-memory stores implement it. Other storage adapters keep working as before.
