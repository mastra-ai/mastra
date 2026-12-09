---
'@mastra/core': patch
---

`resolveWaitUntil` now accepts a request context from any Hono version, so server adapters running on Hono 5 can pass their context without type errors.
