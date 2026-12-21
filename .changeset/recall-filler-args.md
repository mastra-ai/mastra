---
'@mastra/memory': patch
---

Fixed the `recall` tool misreading filler values that strict-schema providers put in optional arguments. A page request (`limit` > 1) that also carries a filled-in `partIndex` now returns the page instead of a single part, unless it asks to view an attachment. Blank or whitespace-only `cursor`, `toolName`, `query`, `groupId`, `threadId`, `before` and `after` are treated as absent; nonblank values are used as sent.
