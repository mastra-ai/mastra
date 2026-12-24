---
'@mastra/hono': minor
'@mastra/deployer': minor
---

Server middleware entries with `runOnPublicRoutes: true` now also run on routes declared with `requiresAuth: false`. Other middleware still skips those routes ([#33476](https://github.com/mastra-ai/mastra/issues/33476)).

```ts
new Mastra({
  server: {
    middleware: [{ path: '*', runOnPublicRoutes: true, handler: rateLimit }],
  },
});
```
