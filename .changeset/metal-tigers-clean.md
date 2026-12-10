---
'@mastra/core': patch
---

Durable agents on the evented engine rebuild a run's tools once per server instead of once per tool call. When several tool calls of one model step reach a server that has not run any step of the run yet, they now share one rebuild of the agent's tools, memory, workspace and processors, and the model step that follows on that server reuses those tools instead of building them again. A failed rebuild is not reused: the next step that needs one builds again.
