---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
'@mastra/mysql': patch
'@mastra/mongodb': patch
---

Made `knowledge.reembed()` faster on databases with network latency. Pages, notes and timeline items embedded in one call are now stored together instead of one at a time, and index records are written in one statement per batch.
