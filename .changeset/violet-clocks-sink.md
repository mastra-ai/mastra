---
'@mastra/core': patch
---

While preparing a run, durable agents now reuse the result of dynamic `workspace`, `memory` and `inputProcessors` functions instead of calling them up to ten times. A function is called again whenever the request context was written since its last call: any `set`, `delete` or `clear`, whether by preparation itself, an input processor, another configuration function or a `tools` function. So an input processor or a `tools` function that routes the request to another workspace or memory is followed, as before. A value changed in place inside the request context (for example a field of an object stored under a key) is not seen; write the key again to route. Nothing is reused while two calls overlap on the same request context object, and each call starts fresh, so a request context that you reuse between calls gets fresh values.

When `inputProcessors` is a function, the processors it returns are now the same instances for input processing and for LLM requests as long as the request context is not written in between, so state kept on a processor instance is shared between the two.

Tool assembly of durable runs is now traced as `agent:prepare-tools` under the agent run span.
