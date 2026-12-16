---
'@mastra/core': patch
---

Durable agent runs that continue on a worker process that did not start them make fewer repeated workspace and memory lookups when the worker rebuilds the run. A lookup that repeats an earlier one on the same request context, with nothing written to the context in between, reuses the earlier result instead of calling the resolver again. When nothing writes to the request context during the rebuild, each of the workspace and memory is looked up once. The order in which the agent's functions run and the handling of a failed rebuild are unchanged.
