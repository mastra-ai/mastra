---
'@mastra/memory': patch
---

Observational Memory no longer sends assistant reasoning to the Observer by default. The Observer could record the assistant's own thinking as something the user said. Reasoning is now also left out of the context that other threads of the same resource show to the agent.

`observation.observeReasoning` now defaults to `false`. Set it to `true` to send reasoning anyway; it is then labeled `Assistant Private Reasoning` in the history the Observer reads.
