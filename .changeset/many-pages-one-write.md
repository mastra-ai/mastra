---
'@mastra/core': minor
'@mastra/pg': patch
'@mastra/libsql': patch
---

Added batch writes to Knowledge storage, so code that writes many pages at once can do it in a few statements instead of several per page. The result is the same as making the single writes one by one in input order: the same pages, notes, links and versions, and activity in the same order.

- `applyPageWrites({ writes })`: creates, updates, moves and deletes pages, adds and removes notes, and replaces page links. The caller passes the scope, depth, position and expected version each write would work out for itself. If any write finds another version, nothing is applied.
- `importers.writeNodes({ deletes, saves })`: deletes and saves imported nodes together. When one node is saved twice, the last save wins.

A batch refuses, before it writes, writes that can't keep input order: two creates, two moves or two deletes of one page; a create, update or move of a page the batch deletes; a create that takes a key a move in the batch frees; and two writes of one note. Make those as single writes in a transaction instead.

Check for the method before calling it. This example stops when the store has none; to support such stores, make the single writes (`createPage`, `updatePage`, ...) in one transaction there instead:

```ts
if (!storage.applyPageWrites) {
  throw new Error('This store has no batch writes');
}
await storage.applyPageWrites({
  writes: [
    {
      op: 'create',
      id: guideId,
      scopeId,
      parentId: docsId,
      key: 'guide',
      name: 'Guide',
      position,
      depth: 2,
      provenance,
    },
    { op: 'update', id: docsId, scopeId, expectedVersion: 3, body: 'See [[Guide]].', provenance },
  ],
});
```

Both are optional: stores that don't implement them keep working. `@mastra/pg` and `@mastra/libsql` implement both. A batch of 5 or 20 new pages, each updated, noted and linked, takes 8 statements on PostgreSQL and 9 on LibSQL.
