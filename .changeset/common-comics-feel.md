---
'@mastra/code-sdk': patch
---

Fixed the Mastra Code ACP server sometimes exiting with code 130 or 143 instead of 0 when stopped with SIGINT or SIGTERM while MCP servers were connected. The MCP client's own signal handlers raced the server's shutdown; ACP sessions now leave signals to the server, which disconnects MCP itself. Hosts that handle signals themselves can do the same with the new `mcpProcessHooks: false` option on `createMastraCode()`.
