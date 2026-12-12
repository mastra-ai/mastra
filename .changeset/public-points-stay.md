---
'@mastra/mcp': minor
---

Fixed progress-tracked MCP tool calls timing out while the server was still reporting progress. Each progress update now restarts the request timeout, so long-running tools that report progress can finish. Fixes #32406.

A new `progressTracking` server option turns on progress tracking, and its `maxDuration` caps how long a tracked tool call can run (default: the greater of 5 minutes and `timeout`). Time spent answering input rounds the server returns as `input_required` results doesn't count, and waiting on an MCP task is limited by `tasks.maxWaitMs` instead.

```ts
const mcp = new MCPClient({
  servers: {
    reports: {
      url: new URL('https://example.com/mcp'),
      // Stop a call after 10 minutes, even if it keeps reporting progress.
      progressTracking: { maxDuration: 10 * 60_000 },
    },
  },
});
```

`enableProgressTracking` is deprecated in favor of `progressTracking`; `enableProgressTracking: true` still works and behaves like `progressTracking: {}`.

Servers now receive an opaque per-request `progressToken` instead of the `runId`, so concurrent calls in one run no longer share a token. `progress.onUpdate` handlers still receive the `runId` (or a generated ID) as `progressToken`.
