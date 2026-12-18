---
'@mastra/core': minor
'@mastra/libsql': patch
'@mastra/pg': patch
---

Added host-only verification and private staging for signed Knowledge archives. Each batch checks live withdrawal receipts and requires an independent history authority. Staged records do not become visible to readers.
