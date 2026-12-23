---
'@mastra/core': patch
---

Fixed `recover()` on durable agents continuing a run with no tools when the agent's tools or workspace could not be resolved. It now rejects with a `MastraError` whose id is `DURABLE_RECOVER_TOOLS_REBUILD_FAILED` (the original error is its `cause`) before calling the model, and the run can be recovered again once the resolver works.
