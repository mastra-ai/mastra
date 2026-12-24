---
'@mastra/core': patch
---

Fixed AgentController thread token usage on durable agents missing steps that ran in another process. The process that runs a step now adds its usage to the thread's total through run hooks, and a step delivered again isn't counted twice. A save that fails is retried when the thread's next step is saved. Generated thread titles are also announced to the matching session through run hooks.
