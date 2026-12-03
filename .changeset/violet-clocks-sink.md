---
'@mastra/core': patch
---

While preparing a run, durable agents now reuse the result of dynamic `workspace`, `memory` and `inputProcessors` functions instead of calling them up to ten times. A result is reused only while the request context holds the same entries it held when the function was called (the same keys, each with the same value or the same object), and never across your input processors: the functions are called again after input processors run, and every call made while they run resolves as before. So an input processor or a `tools` function that routes the request to another workspace or memory is followed, as before.

To signal a change to later functions outside input processors, set the key to a new value; storing the same value or the same object again changes nothing. An object changed in place inside the request context is seen only across input processors, and state a function reads from outside the request context (a closure, a module variable, the `mastra` instance) is not re-read while the context is unchanged. Nothing is reused while two calls overlap on the same request context object, and each call starts fresh, so a request context that you reuse between calls gets fresh values.

When `inputProcessors` is a function, the processors it returns are now the same instances for input processing and for LLM requests as long as the request context is not written in between, so state kept on a processor instance is shared between the two.

Tool assembly of durable runs is now traced as `agent:prepare-tools` under the agent run span.
