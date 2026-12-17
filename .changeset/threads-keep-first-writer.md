---
'@mastra/pg': patch
'@mastra/libsql': patch
---

Added `createThreadIfAbsent` so concurrent first messages cannot overwrite the thread creator's resource, title or metadata.
