---
'@mastra/core': patch
---

Fixed a case where Factory could retry a stopped durable run if one abort message failed after another went through.
