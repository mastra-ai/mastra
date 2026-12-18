---
'@mastra/core': minor
---

Added experimental host-only Knowledge archive capture, retryable publication and independent signature verification. Capture requires a trusted writer fence, withdrawal and lineage checks, content review and a private conditional sink. Keep the snapshot handle to retry publication; losing it requires a new capture.
