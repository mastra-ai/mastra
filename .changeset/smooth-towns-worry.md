---
'@mastra/code-sdk': patch
---

Fixed the Factory remote session so `abort()` returns a promise like a local session, letting callers wait until Factory has stopped the run.
