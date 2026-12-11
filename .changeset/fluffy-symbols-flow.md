---
'@mastra/core': minor
'@mastra/libsql': patch
'@mastra/pg': patch
---

Added `occurredAt` to importer page items. A child page of a timeline sequence now sorts at that time instead of when it was imported, so backfilled pages such as chat threads sit beside their message. Fixed child pages written in a batch (by importers and link updates) not showing on their parent timeline in PostgreSQL and LibSQL storage.
