---
'@mastra/memory': patch
---

Keep background results in the original thread when you branch while a task runs. New branches copy later messages without the running task. A task in the first stored message still has no earlier message to branch from and remains shared.

Also prevent a branched chat from losing a new turn when Observational Memory seals shared messages or adds progress markers to shared replies, even without a background task.
