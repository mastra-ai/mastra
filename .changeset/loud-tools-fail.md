---
'@mastra/core': patch
---

**Durable and evented agents no longer answer without their tools when the tools fail to load.** When an agent's `tools` function threw, for example because a tool server was down, durable and evented runs logged a warning and called the model with no tools. They now fail before calling the model, as regular agents do, and the run's trace records the error.
