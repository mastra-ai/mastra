---
'@mastra/pg': patch
---

Improved trace list speed on Postgres. The trace list, with or without a thread filter, now uses an index to find and order traces instead of sorting every stored trace. Existing databases get the new indexes on startup. The old root span index, which the trace list could not use, is then removed without blocking span writes.
