---
'@mastra/mcp': patch
---

Fixed an HTTP 400, 401, 403 or 404 refusal of one MCP tool call aborting other calls running on the same connection. The refused call was also sent a second time.

When a tool call gets one of these responses, the client now checks whether the connection still works before reconnecting. If it does, only that call fails and other calls continue. An expired session still makes the client reconnect and retry the call once.
