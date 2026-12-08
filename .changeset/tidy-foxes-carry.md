---
'@mastra/core': patch
---

Added an optional `requestContext` parameter to `AgentController.resolveSessionMemory`, so a dynamic memory factory sees the caller's user. The caller's context is copied, not changed.
