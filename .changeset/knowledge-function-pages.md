---
'@mastra/core': minor
'@mastra/playground-ui': minor
---

Added function pages to Knowledge. Pass `function` to `knowledge.upsertPage()` to make a page an instance of an action an importer declares, with its own settings. Agents run it with `knowledge_call`, and it shows as a function in the graph, page tree and page listings.

```ts
await knowledge.upsertPage({
  scope: 'org:acme',
  path: 'web/run-tests',
  name: 'Run tests',
  function: { importer: 'local-shell', name: 'run', config: { folder: 'apps/web' } },
});
```
