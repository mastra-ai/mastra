---
'mastra': patch
'create-factory': patch
---

`mastra init` and `create-factory` now mint scoped Platform API keys. The observability key can only publish traces for its project, and the Factory key gets `org:read`, `org:write` and `integrations:write`, the same grants as `factory:dev`.
