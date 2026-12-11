---
'@mastra/core': patch
---

Durable agents now trace how long a worker takes to rebuild a run it has not seen before. Each rebuild records an `agent:restore-runtime` span under the run's agent span, with the time spent per phase (agent lookup, toolsets, tools, model, memory, workspace, and each processor list) in its metadata as `phasesMs`. The `agent:prepare-tools` span, and spans created while the rebuild runs (such as calls your tool, memory or workspace resolvers make), nest under it. Steps that reuse a rebuild record nothing.

Core's message history save now passes the tracing context to memory, which lets `@mastra/memory` show observational memory's per-step save as a `memory: save` span. A newer `@mastra/memory` used with an older `@mastra/core` keeps working, but its per-step saves record no `memory: save` span; only the save it makes when it seals messages for buffering does.
