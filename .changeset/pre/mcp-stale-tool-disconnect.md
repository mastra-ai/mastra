---
'@mastra/mcp': patch
---

Fixed MCP tools reopening server connections after `MCPClient.disconnect()`. Call `listTools()` again and use the new tools to resume calling the server.
