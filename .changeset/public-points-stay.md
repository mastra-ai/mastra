---
'@mastra/mcp': patch
---

Fixed MCP tool calls with `enableProgressTracking` timing out while the server was still reporting progress. Each progress update now restarts the request timeout, so long-running tools that report progress can finish. A new `progressMaxTotalTimeout` server option caps the total run time (default: the greater of 5 minutes and `timeout`). Fixes #32406.
