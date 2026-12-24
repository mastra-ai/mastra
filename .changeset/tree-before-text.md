---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
---

Added `ctx.items.bodies` to Knowledge importers, so an importer can save its whole page tree first and fill in each page's text over later runs. Knowledge keeps the list of pages that still wait. If someone saves a page's text before the fill arrives, their text stays and the run result reports it.

```ts
await ctx.items.bodies?.declare({ sourceId: '42', title: 'Refunds', parent: 'policies' });

const waiting = await ctx.items.bodies?.list({ limit: 50 });
for (const { sourceId, ticket } of waiting?.items ?? []) {
  await ctx.items.bodies?.fill({ ticket, body: await fetchText(sourceId) });
}
```

`counts.bodies` in the run result reports filled, skipped and stale pages. Existing PostgreSQL and LibSQL databases need `migrateKnowledgePageFills()` once. Until then, `ctx.items.bodies` is `undefined`. This API is experimental.
