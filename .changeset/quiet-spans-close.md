---
'@mastra/core': patch
---

Fixed regular agent traces sometimes ending a blocked model step with an `unknown` outcome. When an output processor blocked a step, the model step span could close before it recorded the block, so traces lost the `blocked` outcome, the `guardrail` stop reason, and the processor that blocked it. The step now records the block before the agent run ends.
