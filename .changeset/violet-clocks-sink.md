---
'@mastra/core': patch
---

While preparing a run, durable agents now run dynamic `workspace`, `memory` and `inputProcessors` functions once before input processors run and once after them (once in all when the run has no input processors), instead of up to ten times. Nothing is cached while input processors run, so an input processor that calls the agent's getters sees the request context as it is at that moment, and the tools of the run follow a workspace or memory that an input processor routed to, as before. Nothing is cached either while two calls overlap on the same request context object; they resolve exactly as before. Each call resolves afresh, so a request context that you reuse and change between calls gets fresh values.

When `inputProcessors` is a function, the processors it returns are now the same instances for input processing and for LLM requests, so state kept on a processor instance is shared between the two.

Tool assembly of durable runs is now traced as `agent:prepare-tools` under the agent run span.
