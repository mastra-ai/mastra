---
'@mastra/factory': patch
---

Fixed Factory running out of memory at startup after the upgrade to the evented engine when many large runs were waiting for an answer. Factory no longer loads or wakes those runs at startup. Each one continues when someone answers it.
