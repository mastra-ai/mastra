---
'@mastra/mongodb': patch
---

Filtered workflow run listings in MongoDB now use an index for the filter and for the newest-first order at the same time.

`listWorkflowRuns()` filtered by `resourceId` and/or `status` always returns runs newest first, but the indexes behind those filters carried no sort order, so MongoDB had to sort the matching runs in memory. Each filter now has a compound index ending in `createdAt`, so the read walks the index in the order it returns.

Databases created before this change gain the new indexes the next time storage initializes; the indexes they already have are left in place.

Relates to #32117.
