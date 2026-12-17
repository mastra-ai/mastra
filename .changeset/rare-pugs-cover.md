---
'@mastra/core': minor
'@mastra/libsql': patch
'@mastra/pg': patch
---

Added read access for Knowledge importers to their own target. `ctx.items.lookup(sourceIds)` returns what a binding stored for each item (page ID, state, name, parent and links as source IDs, body as sent, whether a person edited it), and `ctx.knowledge` reads pages and page activity under the binding's target page only. Both are read-only and optional: hosts that don't implement the new `readItems` and `readKnowledge` hooks keep working, and the members are then undefined.

The Postgres and LibSQL stores add a `body_hash` / `bodyHash` column to importer nodes on init, so a person's edit to any imported page body is reported as `edited`.
