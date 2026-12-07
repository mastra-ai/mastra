---
'@mastra/core': patch
---

Fixed `UnixSocketPubSub` lease acquisition failing with `ENOTEMPTY` when two processes recovered the same stale lock at once. The process that finished recovery no longer throws when the other one is still writing its claim; the other process cleans up instead.
