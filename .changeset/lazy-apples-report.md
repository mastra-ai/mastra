---
'@mastra/libsql': patch
---

Fixed LibSQL sequence item text containing a NUL byte being silently truncated. Report-mode batches now refuse the invalid item and keep valid siblings. Default throw mode refuses the write and rolls back the batch.
