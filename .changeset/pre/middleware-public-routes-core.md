---
'@mastra/core': minor
---

Added `runOnPublicRoutes` to server middleware entries. Middleware skips routes declared with `requiresAuth: false` by default, so logging, rate limits and IP checks never saw those requests. Set the option to run a middleware there too ([#33476](https://github.com/mastra-ai/mastra/issues/33476)).

```ts
new Mastra({
  server: {
    middleware: [{ path: '*', runOnPublicRoutes: true, handler: rateLimit }],
  },
});
```

This includes built-in public routes such as Studio sign-in, so a middleware that rejects unauthenticated requests should use a narrower `path`.
