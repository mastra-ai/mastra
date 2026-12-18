---
'@mastra/core': minor
---

Added read access for Knowledge importers to their own target. `ctx.items.lookup(sourceIds)` returns what a binding stored for each item (page ID, state, name, parent and links as source IDs, body as sent with surrounding whitespace trimmed, whether a person edited it), and `ctx.knowledge` reads pages and page activity under the binding's target page only. Both are read-only and optional: hosts that don't implement the new `readItems` and `readKnowledge` hooks keep working, and the members are then undefined.

```ts
const stored = (await ctx.items.lookup?.(['meeting:1'])) ?? {};
if (stored['meeting:1']?.edited) {
  // a person changed the page since the importer wrote it
}
```

Items written before the upgrade have no stored body baseline until their next upsert.
