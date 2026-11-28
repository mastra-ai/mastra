---
'@mastra/core': minor
'@mastra/pg': patch
'@mastra/libsql': patch
---

Added batch writes to Knowledge storage, so code that writes many pages at once can do it in a few statements instead of several per page. The result is the same as making the single writes one by one in input order: the same pages, notes, links and versions, and activity in the same order.

- `applyPageWrites({ writes })`: creates, updates, moves and deletes pages, adds and removes notes, and replaces page links. The caller passes the scope, depth, position and expected version each write would work out for itself. If any write finds another version, nothing is applied.
- `importers.writeNodes({ deletes, saves })`: deletes and saves imported nodes together. When one node is saved twice, the last save wins.

```ts
await knowledge.applyPageWrites({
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
