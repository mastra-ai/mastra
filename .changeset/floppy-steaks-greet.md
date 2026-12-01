---
'@mastra/core': patch
---

Evented workflows and agents no longer drop a step event that the broker delivers again within 30 seconds. The step's code can run again when that happens.

With Postgres or libSQL storage, only one result is saved for each step and the run continues once. A `foreach` item can still run and save again, and so can an evented agent's tool call, which runs as a `foreach` item. With `storageVersion: 2`, a copy that arrives after the step finished can also run again. One more case is known and not fixed here: when a step calls `bail()` and its event is delivered again after the result was saved and before the run ended, the run continues to the next step.

Make steps and tools safe to run more than once. See [restarting active workflow runs](https://mastra.ai/docs/workflows/overview#restarting-active-workflow-runs) and [make tools safe to repeat](https://mastra.ai/docs/harness/durable-agents#make-tools-safe-to-repeat).
