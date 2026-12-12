---
'@mastra/mongodb': patch
---

Filtered workflow run listings in MongoDB now use an index for the filter and for the newest-first order at the same time.

`listWorkflowRuns()` filtered by `resourceId` and/or `status` always returns runs newest first, but the indexes behind those filters carried no sort order, so MongoDB had to sort the matching runs in memory. Each filter now has a compound index ending in `createdAt`, so the read walks the index in the order it returns. These indexes are attempted when default index creation is enabled.

An index you configure for the same keys now takes precedence over the default definition: your name, keys, uniqueness and options are what the database ends up with. Databases created before this change gain the compound indexes the next time storage initializes, and the indexes they already have are left in place: an existing unique index is never weakened, and initialization never drops an index or rewrites documents.

When a configured unique index cannot be established because a non-unique index on the same keys is already in the database, initialization fails with the manual steps to resolve it rather than continuing without the uniqueness you asked for.

Relates to #32117.
