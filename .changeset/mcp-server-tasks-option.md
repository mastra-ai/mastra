---
'@mastra/code-sdk': minor
'mastracode': minor
---

Added an opt-in `tasks` option to MCP server entries in `mcp.json`, so long-running tools on servers that support MCP Tasks (SEP-2663) can return a task that Mastra Code polls until it finishes. Set `true` or `{ "pollIntervalMs": 5000, "maxWaitMs": 1800000 }`. Tasks stay off by default, a tool call whose task needs user input fails instead of waiting for an answer Mastra Code can't give, and a server with an invalid `tasks` value is skipped with a reason.

```json
{
  "mcpServers": {
    "reports": {
      "url": "https://reports.example.com/mcp",
      "tasks": { "maxWaitMs": 1800000 }
    }
  }
}
```
