---
'@mastra/core': minor
---

Added optional Knowledge withdrawal records for pages, notes and sequence items. Guarded reads omit withdrawn content, and guarded imports reject withdrawn sources without changing ordinary deletion.

Hosts can import `withWithdrawalChecks` and `withdrawalResolver` from `@mastra/core/storage` to guard each opened store.
