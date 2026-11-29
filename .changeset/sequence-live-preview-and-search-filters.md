---
'@mastra/server': patch
'@mastra/client-js': patch
'mastra': patch
---

Keep sequence previews live-only with `includeDeleted: false`, while preserving deleted items in full lists. Reject keyword search combined with a parent filter with HTTP 400 instead of silently ignoring the parent.
