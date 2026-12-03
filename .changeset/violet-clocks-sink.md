---
'@mastra/core': patch
---

While preparing a run, durable agents now run dynamic `workspace`, `memory` and `inputProcessors` functions once before input processors run and, when the run has any input processors (yours or ones the agent adds for memory, workspace or skills), once more after them, instead of up to ten times. The second run sees any value an input processor wrote to the request context, so the tools of the run follow a workspace or memory that an input processor routed to, as before. Each call still resolves them again, so a request context that you reuse and change between calls gets fresh values. Calls that overlap on the same agent and the same request context object can share resolutions, but each call's input processors make the others resolve again, so overlapping calls may run these functions more than twice each.

When `inputProcessors` is a function, the processors it returns are now the same instances for input processing and for LLM requests, so state kept on a processor instance is shared between the two.

Tool assembly of durable runs is now traced as `agent:prepare-tools` under the agent run span.
