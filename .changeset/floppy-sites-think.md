---
'@mastra/core': patch
---

Improved how fast durable agents prepare a run. The dynamic `model` and `instructions` functions now resolve at the same time, then the `workspace` and `memory` functions resolve at the same time after them, and the `inputProcessors`, `outputProcessors` and `errorProcessors` functions resolve at the same time. As the agent lifecycle guide already states, request context values these functions read must exist before the run starts.
