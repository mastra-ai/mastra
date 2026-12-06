---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
---

Knowledge importers can now set three more things on each item (all experimental):

- `key` places an item at a page key you choose under its parent (or the target), instead of one derived from its source ID. Changing it re-keys the page and rewrites links to it. Stores that can't re-key pages refuse keyed items.
- Link markers in `body` (from `knowledgeImportLinkMarker(sourceId)`) render as inline `[[page]]` links once the target page lands, and update when the target moves.
- `fingerprint` (up to 256 characters) is stored with the item. `ctx.items.fingerprints(sourceIds)` reads it back, so an importer can skip refetching items that have not changed.

```ts
await ctx.items.upsert({
  sourceId: 'note-5',
  parent: 'company-1',
  key: 'note-5',
  title: 'Call notes',
  body: `Follow-up with ${knowledgeImportLinkMarker('contact-9')}`,
  links: [{ sourceId: 'contact-9' }],
  fingerprint: record.updatedAt,
});
```

PostgreSQL and LibSQL add the `template` and `fingerprint` columns to the importer node table on startup. A custom importer store must keep a node's `template`, now a required field of `KnowledgeImporterNodeRecord`; the sink leaves an inline-linked body unchanged when the template is missing.

Importers now refuse an item with a newline in a link's `rel` or in a page key (its `key`, a `path` segment, or the `sourceId` it is keyed by). A link whose stored `rel` or target page key still holds a newline waits unresolved, so every links section line stays one line.
