---
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/pg': patch
---

Sequence item writes can log page activity. Pass `activity` (the writer's provenance) to `upsertItem`, `upsertItems`, `removeItem` or `removeItems`: a call that created, updated or removed an item logs one `sequence-updated` event on the sequence page, in the same transaction as the write. The event records who wrote, not how many items changed. Unchanged writes, version mismatches and calls without `activity` log nothing.

```ts
await knowledgeStore.sequences!.upsertItems({
  sequenceId: page.id,
  items: [
    {
      externalId: 'deploy-42',
      occurredAt: new Date(),
      title: 'Deployed',
      writtenBy: 'agent:ops',
      resolvedSchema: null,
    },
  ],
  activity: { author: 'agent:ops' },
});
```
