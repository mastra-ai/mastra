---
'@mastra/fastify': patch
---

Fixed malformed JSON request bodies returning HTTP 500 on Fastify. They now return 400, and the A2A endpoint returns a JSON-RPC parse error (`-32700`), like the Hono and Elysia adapters.
