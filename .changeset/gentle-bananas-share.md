---
'@mastra/core': patch
---

Durable agent runs that continue on a worker process that did not start them resolve the agent's model, memory and workspace once when the worker rebuilds the run, instead of again for the tools, the run state and each processor list. The tools and the run state now use the same memory and workspace instances.
