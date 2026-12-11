---
'@mastra/core': patch
---

Fixed the type of a workflow run’s `fullStream` and `observeStream()` so it includes the `data-*` chunks that `writer.custom()` emits. You can now narrow on `chunk.type === 'data-progress'` and read `chunk.data` without an `any` cast. The new `WorkflowRunOutputChunk` type is exported from `@mastra/core/workflows`.
