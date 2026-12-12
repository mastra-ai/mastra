---
'@mastra/core': patch
---

`Agent.__setThreadRuntimeAgent()` now accepts a `DurableAgent` or a durable wrapper such as the Inngest agent, without a cast to `Agent`.
