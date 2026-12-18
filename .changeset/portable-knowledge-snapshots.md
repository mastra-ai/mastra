---
'@mastra/core': minor
'@mastra/pg': patch
'@mastra/libsql': patch
---

Added experimental host-only Knowledge archive capture, retryable publication and independent signature verification. Capture requires a trusted writer fence, withdrawal and lineage checks, content review and a private conditional sink. Keep the snapshot handle to retry publication; losing it requires a new capture.

PostgreSQL uses a repeatable-read snapshot. PostgreSQL and LibSQL preserve raw page and item references and count deleted records. Capture refuses stores without versioned withdrawal receipts.
