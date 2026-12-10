---
'@mastra/factory': patch
'mastra': patch
---

Factory's MCP server is now easy to find. When the Factory serves its MCP endpoint, the sidebar shows **Connect the MCP server**, which opens a page with the endpoint URL, copyable setup for Claude Code, Codex, Cursor, Claude, ChatGPT and other clients, how sign-in works, and the tools it offers. The new `GET /web/config/mcp` route returns the endpoint URL and its tool list.
