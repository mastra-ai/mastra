---
'@mastra/core': patch
---

Durable agents now run dynamic `workspace`, `memory` and `inputProcessors` functions once while preparing a run, instead of up to ten times. Each call still resolves them again, so a request context that you reuse and change between calls gets fresh values. Calls that overlap on the same agent and the same request context object share one resolution; the next call resolves fresh values once all of them have finished. Within one call, these functions see the request context as it was when they first ran: a value an input processor writes to the context later in the same call no longer reaches them.

When `inputProcessors` is a function, the processors it returns are now the same instances for input processing and for LLM requests, so state kept on a processor instance is shared between the two.

Tool assembly of durable runs is now traced as `agent:prepare-tools` under the agent run span.
