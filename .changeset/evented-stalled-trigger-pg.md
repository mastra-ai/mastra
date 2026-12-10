---
'@mastra/pg': patch
---

Fixed evented workflow runs on PostgreSQL being rolled back when a resume or time travel was delivered to two workers at once, which could run finished steps again.
