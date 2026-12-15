---
'@mastra/react': patch
---

Fixed a single server error replacing the Factory board with a retry prompt. Board reads now retry once on HTTP 500, 502, 503 or 504.
