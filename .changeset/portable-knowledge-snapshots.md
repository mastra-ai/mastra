---
'@mastra/core': minor
---

Added experimental host-only Knowledge archive capture, retryable publication and independent signature verification. Capture requires a writer fence, versioned withdrawal receipts, lineage and content checks, and a private sink. Hosts can retry publication while the snapshot handle and lease remain valid.
