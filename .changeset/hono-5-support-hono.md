---
'@mastra/hono': patch
---

Added support for Hono 5. The `hono` peer dependency now accepts `^4.13.5 || ^5.0.0`, so you can install `@mastra/hono` next to either Hono 4 or Hono 5.

Routes that return no result still respond with an empty JSON body on Hono 5, the same as on Hono 4.

Browser screencast no longer depends on `@hono/node-ws`, which is deprecated and only supports Hono 4. WebSocket upgrades now use `ws` directly, so installs with Hono 5 no longer print a peer dependency warning. If you installed `@hono/node-ws` only for screencast, you can remove it.
