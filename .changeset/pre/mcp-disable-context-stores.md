---
'@mastra/mcp': patch
---

Fixed every disconnected MCP client slowing down the rest of the process on Node 22 and earlier. Each client kept three `AsyncLocalStorage` instances enabled forever, which adds work to every promise and timer in the process, so servers that create a client per request or session got slower over time. `disconnect()` now disables them. A client that connects again works as before.
