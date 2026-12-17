---
'@mastra/core': patch
'@mastra/mcp': patch
---

Fixed MCP process hooks preempting graceful shutdown when used with Mastra server.

`MCPClient.toMCPServerProxies()` now delegates lifecycle ownership to the Mastra instance: process-exit hooks are disabled so MCP cannot call `process.exit()` during the host's HTTP drain and core teardown. Each proxy's `close()` disconnects the underlying MCP connection, and `Mastra.shutdown()` calls it as part of its managed teardown sequence.

Standalone `MCPClient` usage (without Mastra) keeps the default `registerProcessHooks: true` behavior unchanged.
