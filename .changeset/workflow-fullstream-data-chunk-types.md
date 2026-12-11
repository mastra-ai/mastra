---
'@mastra/core': patch
---

Fixed the type of a workflow run’s `fullStream` and `observeStream()` so it includes the `data-*` chunks that `writer.custom()` emits. You can now check `chunk.type === 'data-progress'` to access `chunk.data`, then narrow the payload from `unknown` before using it. The new `WorkflowRunOutputChunk` type is exported from `@mastra/core/workflows`.

If you pass chunks from either stream to a handler typed as `WorkflowStreamEvent`, filter out custom chunks first: `if ('payload' in chunk) handleWorkflowEvent(chunk);`
