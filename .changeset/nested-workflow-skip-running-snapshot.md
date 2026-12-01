---
'@mastra/core': patch
---

Fixed evented workflows where a nested workflow's `shouldPersistSnapshot` skipped `running` snapshots. Such a nested workflow hung at a `.branch()`, passed only one `.foreach()` iteration result to the next step, and could not resume a step suspended two levels deep (`Nested workflow run id not found`). A nested run now always records its initial run, keeping the resource id of the run that started it, because the evented engine uses that record to merge branch results, collect foreach output, and find the run on resume. The record is still deleted when the workflow declines to persist its suspend or terminal snapshot. On workflow storage v2, a resumed run that suspends again and declines that snapshot now has its leftover `running` row deleted as well; that row could not be resumed before either. Top-level workflows on the default storage and the default execution engine are unchanged.
