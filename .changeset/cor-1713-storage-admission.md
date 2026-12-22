---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Added an optional memory storage method, `tryAdmitSignalRun`, that records one run at a time as a thread's run, and an optional run fence on pending signal claims and closes. The Postgres, LibSQL and in-memory stores implement it. Postgres and LibSQL do it in one transaction, so it holds for every server on the same database. A run that starts with stored messages as its input can pass their ids as `inputIds`: it is admitted only while those messages still wait on the thread, and takes them in the same step, so a message another run already answered is not answered again. Stores that do not implement the method behave as before.
