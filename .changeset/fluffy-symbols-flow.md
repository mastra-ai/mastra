---
'@mastra/core': minor
'@mastra/libsql': patch
'@mastra/pg': patch
'@mastra/mongodb': patch
'@mastra/mysql': patch
---

Added `occurredAt` to Knowledge pages. Importer page items, `knowledge_page` creates and edits, and the storage API can set it, and reads return it; `null` on an edit clears it. MongoDB and MySQL now store it too. A child page of a timeline sequence now sorts at that time instead of when it was imported, so backfilled pages such as chat threads sit beside their message. Fixed importer pages under a timeline not showing on it in PostgreSQL and LibSQL storage: an import that writes such pages now writes them one page at a time, so each lands on the timeline.
