---
'@mastra/libsql': minor
'@mastra/pg': minor
'@mastra/mongodb': patch
'@mastra/mysql': patch
---

Stored the resolved `[[Page]]` links of timeline items, so backlinks, link counts and graph edges include them. A stamped item's links are hidden from readers who cannot read one of its stamp scopes.

Link rows now keep the item a `[[page@itemId]]` link points at, in a new nullable `toItemId` column that is added on init. Existing rows get the item the next time their links are repaired or reindexed. If you run with `disableInit`, add the column first (run init once, or apply the migration yourself): until then, link reads and writes fail on a database created before this release.

Init adds indexes on the item link tables, so the links of one item, the items linking a page, and a page's link totals are read by index. On Postgres with a million timeline items and 100,000 links to one page, these reads take under 0.35 s.

MongoDB and MySQL keep no timelines, so their item link reads return nothing; they now refuse an out-of-range `limit` like the other stores.
