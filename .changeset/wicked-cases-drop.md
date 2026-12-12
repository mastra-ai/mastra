---
'@mastra/libsql': patch
---

The libSQL store now supports notifications sent with `idempotencyKey`: when several processes send the same key to a thread at the same moment, it stores one record and only one send handles it. Upgrade this store together with `@mastra/core` to get the guarantee.

Some older tables have no unique key on `("threadId", "id")`, because they hold duplicate rows. On those tables, repeated keys are collapsed only when the sends don't race. Remove the duplicates and restart to add the key.

The store also claims a scheduled notification in one write before it's sent, so two processes don't both send it.
