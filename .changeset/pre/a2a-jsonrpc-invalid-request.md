---
'@mastra/server': patch
---

The A2A endpoint now answers invalid requests with a JSON-RPC error instead of a generic 400: `-32601` for an unknown method name, `-32602` for invalid params, and `-32600` for other malformed requests (missing or non-string `method`, missing `jsonrpc` or `id`, non-object body). The error keeps the request's `id` when it has a valid one.
