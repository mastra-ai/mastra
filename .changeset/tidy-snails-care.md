---
'@mastra/playground-ui': patch
---

Fixed dashboard charts over 7 and 14 days failing to load. Hourly trace and span charts now ask for only as many groups as fit the server's row cap (top groups first), including stored queries that carry the default limit.
