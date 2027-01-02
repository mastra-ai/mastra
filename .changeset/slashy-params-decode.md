---
'@mastra/elysia': patch
---

Fixed route params that contain a slash on Elysia 1.4.32 and later. Elysia now leaves an encoded slash as `%2F` in path params, so an ID like `a/b` reached Mastra's handlers as `a%2Fb`, and a route such as `GET /api/observability/traces/a%2Fb` looked up the wrong trace. The adapter now decodes each param from the request path once, the same way the other server adapters do.
