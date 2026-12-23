---
'@mastra/pg': patch
---

Fixed `PostgresStore` startup hanging when a long-running transaction blocks an index build. A concurrent index build now waits up to 5 seconds on a lock, then logs a warning and is skipped; the next startup builds it. Unique indexes are never skipped, so they still wait. Time spent building the index is not limited. Connections through a transaction pooler such as PgBouncer still wait as before.
