---
'@mastra/server': minor
---

Observability routes now use the reader configured with `new Observability({ reader })` after the server's auth and permission checks. Without `server.auth`, the reader is only used for requests to a loopback host from the same origin.
