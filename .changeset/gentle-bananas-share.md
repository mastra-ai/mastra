---
'@mastra/core': patch
---

Durable agent runs that continue on a worker process that did not start them resolve the agent's model, memory and workspace once when the worker rebuilds the run, instead of again for the tools, the run state and each processor list. The tools and the run state now use the same memory and workspace instances.

**Behavior change on a failed rebuild:** when the worker's memory or workspace lookup fails, the step now fails. Before, a lookup that failed only on its second try, after the tools were built, let the step run without that memory or workspace (its messages were not saved when memory was missing). This applied to agents without output processors, to agents whose output processors an earlier step on the same worker had already restored, and to runs whose call replaced the output processors. Network routing agents never looked up a workspace while building their tools, so for them any failed workspace lookup let the step run; it now fails the step too. Agents with their own output processors already failed the run in these cases.
