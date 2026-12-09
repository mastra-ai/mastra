---
'@mastra/mcp': minor
---

Fixed MCP tool calls with `enableProgressTracking` timing out while the server was still reporting progress. Each progress update now restarts the request timeout, so long-running tools that report progress can finish. Fixes #32406.

A new `progressMaxTotalTimeout` server option caps how long a progress-tracked tool call can run (default: the greater of 5 minutes and `timeout`). Time spent answering input rounds the server returns as `input_required` results doesn't count, and waiting on an MCP task is limited by `tasks.maxWaitMs` instead.

```ts
const mcp = new MCPClient({
  servers: {
    reports: {
      url: new URL('https://example.com/mcp'),
      enableProgressTracking: true,
      // Stop a call after 10 minutes, even if it keeps reporting progress.
      progressMaxTotalTimeout: 10 * 60_000,
    },
  },
});
```

Servers now receive an opaque per-request `progressToken` instead of the `runId`, so concurrent calls in one run no longer share a token. `progress.onUpdate` handlers still receive the `runId` (or a generated ID) as `progressToken`.
