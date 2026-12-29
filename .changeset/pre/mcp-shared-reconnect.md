---
'@mastra/mcp': patch
---

Fixed parallel MCP tool calls failing with `Not connected` after a stdio server exits. Calls that start once the connection has closed now share one reconnect instead of each closing the connection another call just opened.
