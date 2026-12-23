---
'@mastra/pg': patch
---

Fixed `createNotification` creating duplicate pending notifications, or undercounting `coalescedCount`, when several calls with the same `dedupeKey` or `coalesceKey` run at the same time.
