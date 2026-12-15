---
'@mastra/core': patch
'@mastra/memory': patch
'@mastra/pg': patch
---

Fixed `Memory.listThreads` running a pending-branch query before every paginated listing. An ordinary page now takes one visibility-aware storage read instead of listing the pending branches first, so PostgreSQL emits a single COUNT and a single page SELECT. Pending branches stay hidden, with the same totals, page boundaries and ordering, and stores that cannot exclude them keep their current behavior.

Fixes #33303
