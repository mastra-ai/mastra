---
'@mastra/core': patch
---

Fixed the thread-lease check after an evented agent run ends on storage whose run-fencing check is asynchronous, such as MongoDB. When the store reports no run fencing, the check now skips the unnecessary ownership read, and a failed check keeps listening for the thread instead of raising an unhandled rejection.
