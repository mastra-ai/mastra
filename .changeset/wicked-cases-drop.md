---
'@mastra/libsql': patch
---

The libSQL store now supports notifications sent with `idempotencyKey`: when several processes send the same key to a thread at the same moment, it stores one record and only one send delivers it. Upgrade this store together with `@mastra/core` to get the guarantee.

A table created before the unique key on `("threadId", "id")` existed that still holds duplicate rows can't get that key. On such a table, repeated keys are collapsed only when the sends don't race. Remove the duplicates and restart to add the key.

The store also claims a scheduled notification in one write before it's sent, so two processes don't both send it.
