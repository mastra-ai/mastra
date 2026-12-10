---
'@mastra/libsql': patch
---

Storage v2 checkpoint writes can now be limited to a specific stored run, so a late evented resume or time travel can't overwrite a new run that reused the same run id.
