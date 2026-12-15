---
'@mastra/client-js': patch
'@mastra/platform': patch
'@mastra/server': patch
'@mastra/mongodb': patch
'@mastra/spanner': patch
'@mastra/core': patch
'@mastra/libsql': patch
'mastra': patch
'@mastra/mysql': patch
'@mastra/pg': patch
---

Added an optional `expectedItemVersion` to `dataset.updateItem` so a caller can reject an edit that was prepared against an item version someone else has since changed.

Pass the item's current `datasetVersion` (from `addItem`, `getItem` or a previous successful update) and the update only commits while the item is still at that version. When it is not, the call fails with `DATASET_ITEM_VERSION_CONFLICT` and leaves the item, the dataset version and the item history untouched, so two editors racing on the same reference answer cannot pair a new question with an older answer's ground truth.

```ts
const item = await dataset.addItem({ input: { question: 'Where is my invoice?' }, groundTruth: 'Billing' });

// Rejected if anyone changed this item since it was read.
await dataset.updateItem({
  itemId: item.id,
  groundTruth: 'Billing > Invoices',
  expectedItemVersion: item.datasetVersion,
});
```

Omitting the option keeps today's unconditional behaviour, and the precondition is enforced against the item's own version, not the dataset's global version. Storage adapters enforce it inside their existing write transaction (PostgreSQL, MySQL, LibSQL, Spanner and replica-set MongoDB); standalone MongoDB has no transactions, so it rejects the option with `MONGODB_DATASET_ITEM_VERSION_PRECONDITION_REQUIRES_TRANSACTIONS` instead of pretending to be safe. Over HTTP the conflict is a 409 and the rejection is a 400.
