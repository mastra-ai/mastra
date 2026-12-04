---
'@mastra/core': patch
---

Durable agents now prepare a run faster. The dynamic `model`, `instructions` and `memory` functions run at the same time, then the `inputProcessors`, `outputProcessors` and `errorProcessors` functions. The `workspace` function still runs after `model` and `instructions`, so a request context key that `instructions` writes still reaches `workspace`.

Some orderings change: `instructions` no longer sees request context keys that `model` writes, `memory` no longer sees keys that the `model`, `instructions` or `workspace` functions write, and the three processor functions no longer see each other's writes. Set such keys before you call the agent. A `memory` or `instructions` function can now run even when the model fails to resolve; no thread is created in that case.
