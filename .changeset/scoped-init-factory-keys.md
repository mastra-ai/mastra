---
'mastra': patch
'create-factory': patch
---

`mastra init` and `create-factory` now mint scoped Platform API keys when scoped API keys are enabled for your organization: the observability key can only publish traces for its project, and the Factory key gets the same grants as `factory:dev`. With the flag off, keys are minted as before.
