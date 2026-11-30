---
'@mastra/core': patch
---

Deprecated `run.restart()` for evented workflows. It still works, and now logs a warning: the pubsub redelivers the events of an interrupted run, so restarting a run that's still live can run its steps twice.
