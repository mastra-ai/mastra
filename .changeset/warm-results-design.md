---
'@mastra/server': minor
---

Observability routes now use the reader configured with `new Observability({ reader })` after the server's auth and permission checks. Without `server.auth`, the reader only answers Studio at `localhost` under `mastra dev`; a built app answers 403.
