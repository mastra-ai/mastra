---
'@mastra/next': patch
---

Added support for Hono 5. The `hono` peer dependency now accepts `^4.13.5 || ^5.0.0`, so you can install `@mastra/next` next to either Hono 4 or Hono 5 without peer dependency errors.

The route handlers no longer import `hono/vercel`, which Hono 5 removed.
