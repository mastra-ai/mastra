---
'@mastra/libsql': patch
---

Make workflow ownership claims and renewals single-request atomic operations so they no longer hold the LibSQL writer lock across separate HTTP requests.
