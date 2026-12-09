---
'@mastra/core': patch
---

Durable agents now trace how long a worker takes to rebuild a run it has not seen before. Each rebuild records an `agent:restore-runtime` span under the run's agent span, with the time spent per phase (agent lookup, toolsets, tools, model, memory, workspace, processors) in its output, and the `agent:prepare-tools` span and Platform call spans nested under it. Steps that reuse a rebuild record nothing.
