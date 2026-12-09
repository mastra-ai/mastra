---
'@mastra/core': patch
---

Fixed durable agents running the wrong input and error processors when a run continues in another process or is recovered after a crash. Processors set in the agent's `defaultOptions` now run there, as they do in the process that started the run. When the call passed its own processors, recovery no longer falls back to the agent's.
