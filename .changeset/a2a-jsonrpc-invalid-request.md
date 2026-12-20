---
'@mastra/server': patch
---

Fixed the A2A endpoint returning Mastra's generic `400 Invalid request body` for invalid JSON-RPC requests. An unknown method now returns a JSON-RPC error with code `-32601`, invalid params return `-32602`, and any other malformed request returns `-32600`, each with `jsonrpc: "2.0"` and `id: null`.
