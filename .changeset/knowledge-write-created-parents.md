---
'@mastra/core': patch
---

A `knowledge_page` write whose name is a path, such as `source/a`, now lists the empty parent pages it created in `createdParents` (id, name and ref). Before, those parents were made without any sign in the result.
