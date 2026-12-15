---
'@mastra/mcp': patch
---

Background MCP tasks count a lost attempt against the background task manager's new delivery budget instead of its retries. `recover: true` still runs a lost task once more, and a task with `recover: false` still never runs twice, including when its server shuts down gracefully.

Requires `@mastra/core` 1.90.0 or later.
