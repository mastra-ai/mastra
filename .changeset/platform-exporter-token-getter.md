---
'@mastra/observability': minor
---

MastraPlatformExporter accepts an accessToken getter, called before each request, so hosts can rotate short-lived tokens.

```ts
new MastraPlatformExporter({
  accessToken: async () => mintShortLivedToken(),
});
```
