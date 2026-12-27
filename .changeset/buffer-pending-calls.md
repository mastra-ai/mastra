---
'@mastra/memory': patch
---

Prevent Observational Memory from saving stale copies of another run’s messages when buffering a shared thread. This preserves tool results and replies added after the buffer read.
