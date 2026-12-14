---
'@mastra/core': patch
---

Export GOAL_REQUEST_CONTEXT_KEY from @mastra/core/tools, and project a goal objective onto the request context even when no thread-state store is configured. Without storage the objective lasts for that request only.
