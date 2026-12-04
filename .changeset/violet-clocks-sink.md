---
'@mastra/core': patch
---

While preparing a run, durable agents now reuse the result of dynamic `workspace`, `memory` and `inputProcessors` functions instead of calling them up to ten times. A result is reused only while the request context keeps the entries it had when the function was called (the same keys, each with the same value or object), and never across your input processors, after which the functions are called again. A result is not kept at all when the context was written while the function ran, even if the value was put back.

Routing to another workspace or memory is followed as before when an input processor changes the context in any way, or when another function, such as a `tools` function, sets a key to a new value. Storing the same value or object again, or changing an object in place outside input processors, is not seen. Neither is state a function reads from outside the request context, such as a closure, a module variable or the `mastra` instance. Nothing is reused while two calls overlap on the same request context object, and each call starts fresh.

When `inputProcessors` is a function, the processors it returns are now the same instances for input processing and for LLM requests as long as the request context is not written in between, so state kept on a processor instance is shared between the two.

Tool assembly of durable runs is now traced as `agent:prepare-tools` under the agent run span.
