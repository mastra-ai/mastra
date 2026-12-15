---
'@mastra/server': minor
---

Observability routes now use the reader configured with `new Observability({ reader })` after the server's auth and permission checks. Without `server.auth`, the reader only answers Studio at `localhost` under `mastra dev`; a built app answers 403. The reader applies the routes' own rules: requests scoped by `organizationId` answer 501 on the routes that filter by it, review-status updates from a resource-scoped caller answer 501, feedback is recorded as the signed-in user, and the caller's `authorization` and `cookie` headers aren't passed on.
