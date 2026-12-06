---
'@mastra/core': patch
---

Durable agent errors raised when a run can't be rebuilt on another server now say which piece of run state was missing. `DURABLE_AGENT_TOOLSETS_UNAVAILABLE` and `DurableProcessorRebuildError` keep their messages and add `field`, `mode`, `source` and `processId` (also in `details`). `DurableProcessorRebuildError` now also has the id `DURABLE_AGENT_PROCESSOR_REBUILD_FAILED`.
