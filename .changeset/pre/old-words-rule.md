---
'@mastra/core': patch
'@mastra/inngest': patch
---

Fixed AgentController thread token usage leaving out the tokens a model step used before it failed. `runHooks.onError` now receives the failed step's `usage` when the step reported any, and the thread's total counts it on regular and durable runs.
