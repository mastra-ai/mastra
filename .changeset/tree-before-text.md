---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
---

Added `deferBody: true` to `ctx.items.declare()` and `ctx.items.bodies` to Knowledge importers, so an importer can save its whole page tree first and fill in each page's text over later runs. Knowledge keeps the list of pages that still wait. If someone saves a page's text before the fill arrives, their text stays and the run result reports it.

```ts
if (!ctx.items.bodies) throw new Error('This host does not support page fills.');
await ctx.items.declare({ sourceId: '42', title: 'Refunds', parent: 'policies', deferBody: true });

const waiting = await ctx.items.bodies.list({ limit: 50 });
for (const { sourceId, ticket } of waiting.items) {
  await ctx.items.bodies.fill({ ticket, body: await fetchText(sourceId) });
}
```

Plain declarations do not start a wait. `counts.bodies` in the run result reports filled, skipped and stale pages. PostgreSQL and LibSQL add the table during Knowledge setup. This API is experimental.

If you use the experimental importer storage API from `@mastra/core@1.92.0-alpha.19`, replace `declarePageFill` with `declarePageFills` and pass an array of pages. Instead of `fillPage`, call `lockPageFills` in a transaction, write text only for pages marked `waiting`, then call `dropPageFills` for completed pages in the same transaction.
