---
'@mastra/memory': patch
---

Fixed the `recall` tool hinting at search when search is not configured. The `before`, `after`, and `limit` descriptions no longer mention search or observations in browse-only mode, so models stop making search calls that fail validation.
