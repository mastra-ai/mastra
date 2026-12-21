---
'@mastra/server': patch
'@mastra/hono': patch
'@mastra/elysia': patch
'@mastra/express': patch
'@mastra/fastify': patch
'@mastra/koa': patch
---

Fixed the A2A endpoint answering a body that isn't valid JSON with a generic `400 Invalid request body`. It now returns a JSON-RPC parse error (`-32700`), as the JSON-RPC 2.0 spec requires. This applies on Hono and Elysia, where Mastra parses the body itself; on Express, Fastify and Koa, malformed JSON is rejected by the framework's own body parser before it reaches Mastra.
