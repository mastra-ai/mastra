---
'@mastra/pg': patch
---

Preserve the first refusal in a sequence-item removal batch when a later item ID contains a NUL character. PostgreSQL prefetch excludes unbindable IDs and checks earlier removals before refusing that ID, without aborting the SQL transaction. Failed batches still roll back all removals, and a later valid retry works.
