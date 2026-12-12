---
'@mastra/server': patch
---

Sped up the built-in MCP server. Tool input schemas are now converted once and reused, so each MCP request no longer spends ~300ms rebuilding the stored-agent schemas.
