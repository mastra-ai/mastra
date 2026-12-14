---
'@mastra/core': patch
---

Fixed durable agent thread runs that hit `modelSettings.timeout.totalMs` never finishing. Thread subscribers now receive a `failed` run status, and the next `sendMessage()` starts a new run instead of being delivered into the timed-out one.
