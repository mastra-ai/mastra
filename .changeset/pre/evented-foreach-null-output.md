---
'@mastra/core': patch
'@mastra/convex': patch
---

Fixed evented workflows hanging when a `.foreach()` step returned `null` or `undefined` for an item. The run now finishes with the same output as the default engine, for example `[10, null, undefined, 40]`, and failed or suspended runs read back from storage show plain `null`/`undefined` for those items.
