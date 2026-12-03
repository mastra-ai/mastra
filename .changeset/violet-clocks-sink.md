---
'@mastra/core': patch
---

While preparing a run, durable agents now reuse the result of dynamic `workspace`, `memory` and `inputProcessors` functions instead of calling them up to ten times. A function is called again whenever the request context was written since its last call: any `set`, `delete` or `clear`, whether by preparation itself, an input processor, another configuration function or a `tools` function. So an input processor or a `tools` function that routes the request to another workspace or memory is followed, as before. A value changed in place inside the request context (for example a field of an object stored under a key) is not seen; write the key again to route. State a function reads from outside the request context (a closure, a module variable, the `mastra` instance) is not re-read either while the context is unchanged. Nothing is reused while two calls overlap on the same request context object, and each call starts fresh, so a request context that you reuse between calls gets fresh values.

When `inputProcessors` is a function, the processors it returns are now the same instances for input processing, for LLM requests and for tool assembly as long as the request context is not written in between, so state kept on a processor instance is shared between them. A custom input processor that keeps loaded-tool state on its own instance during `processInput` is now asked for its loaded tools on that same instance when the run's tools are assembled, where before a fresh instance was asked, so the run can get a different tool set. The built-in `ToolSearchProcessor` is not affected.

Tool assembly of durable runs is now traced as `agent:prepare-tools` under the agent run span.
