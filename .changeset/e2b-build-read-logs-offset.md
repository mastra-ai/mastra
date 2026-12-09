---
'@mastra/e2b': patch
---

Factory environment build reads fetch the build log only when asked, from the given `logsOffset`, so polling a build's status no longer downloads its whole log each time. A failed build also reports `failedStep`, the build step that failed, when E2B names one.

```ts
// Before: builds.get(ctx, settings, buildId) returned the whole log.
// After: ask for a page, then read the next one from where it ended.
const first = await builds.get(ctx, settings, buildId, { logsOffset: 0 });
const next = await builds.get(ctx, settings, buildId, { logsOffset: first.logs?.length ?? 0 });
```
