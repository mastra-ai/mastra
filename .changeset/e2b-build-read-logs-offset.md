---
'@mastra/e2b': patch
---

Factory environment build reads fetch the build log only when asked, from the given `logsOffset`, so polling a build's status no longer downloads its whole log each time. A failed build also reports `failedStep`, the build step that failed, when E2B names one.

Before, `builds.get()` without an offset returned the whole log. Now it returns no log, and `logsOffset` returns one page: start at 0 and add the lines returned until a page comes back empty.

```ts
let logsOffset = 0;
for (;;) {
  const build = await builds.get(ctx, settings, buildId, { logsOffset });
  const page = build.logs ?? [];
  if (page.length === 0) break;
  logsOffset += page.length;
}
```
