---
'@mastra/core': patch
---

Fixed missing channel webhook routes for agents exposed by an MCP server. When `new Mastra()` received both `mcpServers` and `server`, the webhook routes of those agents were dropped, so channel messages never reached them.
