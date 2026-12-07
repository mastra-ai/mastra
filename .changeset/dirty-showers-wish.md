---
'@mastra/pg': patch
---

Workflow steps on storage v2 start with less data sent between the client and Postgres: the previous step is marked as continued in SQL from its stored row, instead of its result being read by the client and written back.
