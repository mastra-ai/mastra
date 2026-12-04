---
'@mastra/libsql': patch
---

Workflow steps on storage v2 start with less data read from and written to LibSQL: the previous step is marked as continued in SQL from its stored row, instead of its result being read and written back.
