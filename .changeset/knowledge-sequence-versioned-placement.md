---
'@mastra/core': patch
---

A version-checked sequence item edit (`expectedVersion`) that names an `after` or `before` anchor is now placed against where that anchor is now, even when it repeats an earlier request at the same edit time. Before, it could return `unchanged` and leave the item on the wrong side of an anchor that had moved. An edit already beside its anchor keeps its key. Unversioned replays, such as importer retries, still keep their key.
