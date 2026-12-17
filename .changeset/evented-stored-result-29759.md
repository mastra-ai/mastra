---
'@mastra/core': patch
---

Fixed evented workflow runs storing the last step's result record as the run's `result`. A successful run now stores the workflow output, as the default engine does, so `getWorkflowRunById()` returns the same `result` for both engines.

Suspended and canceled evented runs no longer store a `result`. Runs stored before this fix keep their old `result` shape.

Fixes [#29759](https://github.com/mastra-ai/mastra/issues/29759) and [#32991](https://github.com/mastra-ai/mastra/issues/32991).
