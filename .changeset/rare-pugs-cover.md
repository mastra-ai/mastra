---
'@mastra/core': minor
'@mastra/libsql': patch
'@mastra/pg': patch
---

Added read access for Knowledge importers to their own target. `ctx.items.lookup(sourceIds)` returns what a binding stored for each item (page ID, state, name, parent and links as source IDs, body as sent, whether a person edited it), and `ctx.knowledge` reads pages and page activity under the binding's target page only. Both are read-only and optional: hosts that don't implement the new `readItems` and `readKnowledge` hooks keep working, and the members are then undefined.

```ts
const stored = (await ctx.items.lookup?.(['meeting:1'])) ?? {};
if (stored['meeting:1']?.edited) {
  // a person changed the page since the importer wrote it
}
```

`@mastra/pg` and `@mastra/libsql` store a hash of each imported page body (a new `body_hash` / `bodyHash` column on importer nodes, added on init), so `edited` reports a person's edit to the body. Items written before the upgrade get the hash on their next upsert.
