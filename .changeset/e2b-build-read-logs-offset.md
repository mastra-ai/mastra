---
'@mastra/e2b': patch
---

Factory environment build reads fetch the build log only when asked, from the given `logsOffset`, so polling a build's status no longer downloads its whole log each time. A failed build also reports `failedStep`, the build step that failed, when E2B names one.

```ts
const build = await builds.get(ctx, settings, buildId, { logsOffset: 0 });
console.log(build.status, build.failedStep, build.logs?.length ?? 0);
```
