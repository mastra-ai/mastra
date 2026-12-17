---
'@mastra/core': patch
---

Fixed scheduled agent runs being cut off during shutdown. `AgentScheduleWorker` now honors the `drainTimeout` passed to `mastra.stopWorkers()`: in pull mode it forwards the remaining budget to its transport instead of falling back to 5 seconds, and in push mode it waits for in-flight schedule fires (including `onFinish` hooks and trigger history) before returning.
