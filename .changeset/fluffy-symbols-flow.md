---
'@mastra/core': minor
'@mastra/libsql': patch
'@mastra/pg': patch
---

Added `occurredAt` to importer page items. A child page of a timeline sequence now sorts at that time instead of when it was imported, so backfilled pages such as chat threads sit beside their message. Fixed importer pages under a timeline not showing on it in PostgreSQL and LibSQL storage: an import that writes such pages now writes them one page at a time, so each lands on the timeline.
