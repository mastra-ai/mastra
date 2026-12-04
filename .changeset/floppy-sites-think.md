---
'@mastra/core': patch
---

Improved how fast durable agents prepare a run. The dynamic `model`, `instructions` and `memory` functions now resolve at the same time, and so do the `inputProcessors`, `outputProcessors` and `errorProcessors` functions. The `workspace` function still resolves after `model` and `instructions`. As the agent lifecycle guide already states, request context values these functions read must exist before the run starts.
