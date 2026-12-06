---
'@mastra/libsql': minor
'@mastra/pg': minor
---

Stored the resolved `[[Page]]` links of timeline items, so backlinks, link counts and graph edges include them. A stamped item's links are hidden from readers who cannot read one of its stamp scopes.

Link rows now keep the item a `[[page@itemId]]` link points at, in a new nullable `toItemId` column that is added on init. Existing rows get the item the next time their links are repaired or reindexed.
