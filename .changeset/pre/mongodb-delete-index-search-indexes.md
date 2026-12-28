---
'@mastra/mongodb': patch
---

Fixed `MongoDBVector` losing its search index when you delete an index and create it again with the same name. `deleteIndex` dropped the collection but could leave its search indexes behind. The new index then attached to the old one, which MongoDB removed, so `upsert` failed and `query` returned nothing, or `createIndex` threw `CONFLICT`.

`deleteIndex` now drops the search indexes first and waits for MongoDB to remove them, for up to 60 seconds.
