---
'@mastra/core': patch
---

Fixed durable agents continuing a parked run with no tools when it was resumed on another Mastra instance whose tools resolver threw. `approveToolCall()` and other cold resumes now reject with a `MastraError` whose id is `DURABLE_RESUME_TOOLS_REBUILD_FAILED` (the resolver's error is its `cause`) before any tool or model call, and the run stays parked so it can be resumed again once the resolver works.
