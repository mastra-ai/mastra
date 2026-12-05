---
'@mastra/code-sdk': patch
---

Fixed model calls that failed with "No usable credential" when two calls prepared tenant credentials on the same request at the same time. Each call now reads a resolved credential policy, whichever lookup finishes first, and an older lookup that finishes late can no longer replace a newer result.
