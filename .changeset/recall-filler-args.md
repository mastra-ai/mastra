---
'@mastra/memory': patch
---

The `recall` tool no longer misreads filler values that strict-schema providers put in optional arguments. A page request (`limit` > 1) that also carries a filled-in `partIndex` now returns the page instead of a single part, and placeholder strings such as `none`, `null` or `x` in `cursor`, `toolName`, `query`, `groupId`, `threadId`, `before` and `after` are treated as absent.
