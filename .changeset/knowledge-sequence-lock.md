---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Agent writes through `knowledge_sequence` no longer race importer flushes. Before, an importer could change or remove an item between the agent's ownership or reply-root check and its write, so an agent could overwrite an item it no longer owned or reply under a root that was just removed.

Sequence storage now has `lockSequence({ sequenceId })`. Inside a write transaction it holds off item writes on that sequence in every other transaction until the transaction ends, and returns the sequence record read under the lock (or `null` when the sequence isn't live). `knowledge_sequence` takes it right after the page lock, before it reads the items its write depends on.

```ts
await storage.transaction(async tx => {
  await tx.lockPages([pageId]);
  const sequence = await tx.sequences!.lockSequence({ sequenceId: pageId });
  // Reads of items here see no concurrent item writes until the transaction commits.
});
```

PostgreSQL locks the sequence row. LibSQL and in-memory storage already run one write transaction at a time, so there it rereads the record.
