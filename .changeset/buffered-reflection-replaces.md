---
'@mastra/core': patch
'@mastra/memory': patch
'@mastra/pg': patch
'@mastra/libsql': patch
'@mastra/mysql': patch
'@mastra/mongodb': patch
'@mastra/mssql': patch
'@mastra/oracledb': patch
'@mastra/convex': patch
---

Fixed Observational Memory duplicating observations when several processes buffered a reflection for the same thread or resource at once. A second buffered reflection used to be appended to the first, and its token counts added, so activation replaced the reflected observations with two or more summaries of the same lines. A buffered reflection now replaces the stored one only when nothing is buffered yet or the stored one covers fewer observation lines, and its token counts are stored as they are. `updateBufferedReflection` now resolves `true` when it stored the reflection and `false` when it kept the stored one, and Observational Memory stages extracted values (task, title and other extractor values) only for the reflection that was stored, so a losing writer with the same summary text no longer replaces the winner's values. See [#32378](https://github.com/mastra-ai/mastra/issues/32378).

LibSQL, PostgreSQL, MySQL, MongoDB, SQL Server and Convex preserve a zero reflected-line count when reading a buffered reflection, so accepted zero-count writes can stage their extracted values. A delayed writer that covered fewer lines also keeps values already staged for a longer reflection of the same record.
