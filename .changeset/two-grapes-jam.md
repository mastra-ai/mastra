---
'@mastra/factory': minor
---

Added an experimental `experimentalWorkflowStorageV2` option to `MastraFactory`. When on, new runs of Factory's board workflow and environment build workflow use workflow storage version 2, which writes only what changed instead of rewriting the whole run each time. Runs already stored keep their version. Needs `@mastra/pg` or `@mastra/libsql` storage.

```ts
const factory = new MastraFactory({
  storage,
  experimentalWorkflowStorageV2: true,
});
```
