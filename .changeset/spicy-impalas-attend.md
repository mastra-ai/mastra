---
'@mastra/inngest': patch
---

Fixed parallel `.foreach()` loops returning swapped, duplicated or missing results. Each item now gets its own result. This happened when:

- items retried or finished at different speeds, with more items than the `concurrency` limit
- items were nested workflows that resumed from suspend, mostly on storage with network latency such as Postgres

Update `@mastra/core` together with this package to get the fix for loops over regular steps.

**Upgrading:** runs that are already in progress when you deploy finish the way they started, so the fix applies to new runs and to runs resumed after the deploy. Avoid serving a run from both versions: if you roll back, or run old and new versions side by side, a run that started on the new version can repeat finished `.foreach()` items or fail. Ref [#24044](https://github.com/mastra-ai/mastra/issues/24044).
