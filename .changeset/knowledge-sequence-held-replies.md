---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Knowledge importers can send a sequence reply before its parent. The importer host writes such a reply at the root of the sequence with `pendingParentId` set to the parent it named, and moves it under that parent in the flush where the parent arrives. Until then the reply is readable at root; if the parent never arrives it stays there. `upsertItems` takes `parents: 'hold'` for this; without it a missing parent is still refused. Results mark a held item `held: true` and a parent that collected waiting replies `reparented: <count>`. A held item is not moved when that would nest replies, or when it was removed. Replaying a flush changes nothing. Moving waiting replies costs one read per call that writes root items, on top of the bulk write, and LibSQL now writes 49 rows per statement (one more column).
