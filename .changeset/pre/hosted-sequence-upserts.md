---
'@mastra/platform': patch
---

Fixed `PlatformKnowledge` sequence upserts. A compatible service now locks the page and sequence together and checks the current schema before writing the batch. Older services report the operation as unsupported.

```ts
const storage = await knowledge.getStorage();
await storage.sequences!.upsertItems({
  sequenceId: pageId,
  items: [{ externalId: 'edition-1', occurredAt: new Date('2026-01-01'), body: 'First edition', writtenBy: 'host', resolvedSchema: null }],
});
```
