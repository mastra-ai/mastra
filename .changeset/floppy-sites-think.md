---
'@mastra/core': patch
---

Durable agents now resolve their model, instructions, workspace and memory at the same time when they prepare a run, then their input, output and error processors at the same time, so preparation waits for the slowest of them instead of their sum.

Dynamic configuration functions of a durable agent can therefore run at the same time. One must not depend on another having run first, for example by reading a request context value that another one writes. A `workspace` function with its filesystem and sandbox resolvers, a `memory` function or an `instructions` function can now run even when model resolution fails; no thread is created in that case.
