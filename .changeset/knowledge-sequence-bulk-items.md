---
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/pg': patch
---

Knowledge sequence stores can write many items at once. `store.sequences.upsertItems` and `removeItems` apply a list of items in order in one transaction, each as `upsertItem` or `removeItem` would after the ones before it, so an item can name a position anchor written earlier in the same call. Results come back in input order, and one refused item refuses the whole call with nothing written. LibSQL and PostgreSQL read and write in chunks (58 rows on LibSQL, 100 on PostgreSQL), so a call costs a few statements per chunk instead of several per item. On a position-ordered sequence, explicit positions add one read, appends add one, and `after` / `before` anchors on stored items share one grouped read. Relative placement reuses a cached gap when it covers the anchor; an anchor the call itself placed can need an extra read when no cached gap covers it. When the call has moved stored neighbours away from an anchor, the extra read skips their old positions, so a run of moved neighbours costs one read rather than one per pair. `getItemsByExternalId` returns the stored items, deleted ones included, for a list of source IDs; it takes no read scope and is meant for hosts such as importers, not for agent-facing reads.

On PostgreSQL, a call that would store a NUL byte (U+0000) in an item's text, links or properties, or a lone surrogate in its links or properties, is refused with nothing written. This holds when a later input in the same call replaces that mutation, and an earlier unstorable mutation is reported before a later refusal.

```ts
// Two deploys in one call, written in order in one transaction.
const results = await store.sequences.upsertItems({
  sequenceId,
  items: [
    {
      externalId: 'deploy-4821',
      occurredAt: new Date('2026-12-01T10:00Z'),
      title: 'Deploy 4821',
      writtenBy: 'importer:deploys',
      resolvedSchema: null,
    },
    {
      externalId: 'deploy-4822',
      occurredAt: new Date('2026-12-01T10:05Z'),
      title: 'Deploy 4822',
      writtenBy: 'importer:deploys',
      resolvedSchema: null,
    },
  ],
});
// results[0].status === 'created', results[1].status === 'created'
```
