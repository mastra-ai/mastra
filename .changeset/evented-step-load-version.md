---
'@mastra/core': patch
---

Evented workflows on storage v1 now load the run for each step event from the v1 table only. Before, every `workflow.step.run` and `workflow.step.end` delivery also looked the run up in the storage v2 table first, which cost one extra database query per step event on Postgres and LibSQL.
