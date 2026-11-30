---
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/pg': patch
---

Knowledge sequence stores can write many items at once. `store.sequences.upsertItems` and `removeItems` apply a list of items in order in one transaction, each as `upsertItem` or `removeItem` would after the ones before it, so an item can name a parent or a position anchor written earlier in the same call. Results come back in input order, and one refused item refuses the whole call with nothing written. LibSQL and PostgreSQL read and write in chunks (52 rows on LibSQL, 100 on PostgreSQL), so a call costs a few statements per chunk instead of several per item. `getItemsByExternalId` returns the stored items, deleted ones included, for a list of source IDs; it takes no read scope and is meant for hosts such as importers, not for agent-facing reads.
