---
'@mastra/inngest': patch
---

Fixed parallel `.foreach()` loops over a nested workflow returning swapped, duplicated or missing results after resuming from suspend. This mostly affected storage with network latency, such as Postgres. Each item now gets its own result.

**Upgrading:** if you deploy while a run is partway through a `.foreach()` over a nested workflow, nested workflows that already finished in that execution can run again. Let those runs finish or reach a suspend point before you deploy. Ref [#24044](https://github.com/mastra-ai/mastra/issues/24044).
