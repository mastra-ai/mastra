---
'@mastra/core': patch
---

Fixed a stalled evented resume or time travel overwriting a new run that reused the same run id. On storage v2, the late save now only applies to the run it read; if that run was deleted and its id reused, the save is skipped.
