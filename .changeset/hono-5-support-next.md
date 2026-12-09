---
'@mastra/next': patch
---

Added support for Hono 5. The `hono` peer dependency now accepts `^4.13.5 || ^5.0.0`, so you can install `@mastra/next` next to either Hono 4 or Hono 5.

With Hono 5, npm and pnpm print a peer dependency warning for `@hono/node-ws`, which only declares Hono 4 support. The install still succeeds, but it fails if you enable strict peer dependencies (`npm install --strict-peer-deps` or pnpm's `strict-peer-dependencies=true`).

The route handlers no longer import `hono/vercel`, which Hono 5 removed.
