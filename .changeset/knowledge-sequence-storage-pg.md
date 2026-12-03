---
'@mastra/pg': patch
---

PostgreSQL Knowledge stores can now hold sequences, with the same behaviour as the in-memory and LibSQL stores: items with a title, body, links, properties and type, upserted by the source's own ID, tombstoned deletes, time or position order, item schema names with properties checked against the schema each write passes, child pages kept in step as page items, reads in either direction by cursor, time range, parent item or type, visibility through the live sequence page, and purge of deleted sequences in bounded batches. Writers to one sequence are serialized with a row lock. A page move racing a merge of the same pages no longer deadlocks. The built-in importer host and the agent tools don't write sequence items yet; marking a page as a sequence and changing its child pages do.

```ts
const knowledge = (await storage.getStore('knowledge'))!;
await knowledge.sequences!.markSequence({ pageId: page.id, orderBy: 'timeline' });
await knowledge.sequences!.upsertItem({
  sequenceId: page.id,
  externalId: 'deploy-4812',
  occurredAt: new Date('2026-11-23T12:00:00Z'),
  body: 'Rolled back after a failed health check.',
  resolvedSchema: null, // free-form properties
  writtenBy: 'importer:deploys',
});
```
