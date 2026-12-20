---
'@mastra/server': patch
'@mastra/core': patch
'@mastra/hono': patch
'@mastra/express': patch
'@mastra/fastify': patch
'@mastra/koa': patch
'@mastra/elysia': patch
---

The A2A endpoint now answers invalid requests with a JSON-RPC error instead of a generic 400: `-32601` for an unknown method name, `-32602` for invalid params, and `-32600` for other malformed requests (missing or non-string `method`, missing `jsonrpc` or `id`, non-object body). The error keeps the request's `id` when it has a valid one.

`onValidationError` hooks now receive the raw value that failed validation as an optional third argument (the request body for body errors).
