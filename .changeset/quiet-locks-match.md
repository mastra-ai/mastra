---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
'@mastra/mongodb': patch
---

Added conditional notification updates. `updateNotification` accepts `ifMatch: { status, deliveredSignalId? }` and only writes when the stored record still has those values, checked as part of the write; otherwise it returns the current record unchanged. Storages that honor it set `supportsConditionalUpdate` to `true` (in-memory, PostgreSQL, LibSQL, and MongoDB). When a notification's woken run fails before the agent reads it, the retry bookkeeping now uses this, so a notification read through the inbox at the same moment is never overwritten. With a storage adapter that doesn't support conditional updates, a failed wake isn't retried, which keeps the earlier behavior rather than risk undoing an inbox read, dismiss, or archive.

`@mastra/mongodb` now reads the record returned by `updateNotification` from the primary, so a client configured to read from secondaries never returns values from before the write.
