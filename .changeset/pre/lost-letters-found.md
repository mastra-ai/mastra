---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Fixed Knowledge importer runs failing when one item holds text the database can't save. That is half of a surrogate pair (for example, an emoji cut in two) on any store, or a NUL character on PostgreSQL and LibSQL. LibSQL could also save the item without the text after the NUL. Now only that item is refused as `invalid`, with its field, and the rest of the run is saved. Remove the character and send the item again to import it.
