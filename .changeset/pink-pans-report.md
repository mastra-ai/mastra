---
'@mastra/pg': patch
---

The PostgreSQL store now supports notifications sent with `idempotencyKey`: when several processes send the same key to a thread at the same moment, it stores one record and only one send handles it. Upgrade this store together with `@mastra/core` to get the guarantee.

A table created before the primary key on `("threadId", "id")` existed that the store couldn't migrate, because it still holds duplicate rows or the database role can't alter it, has no such key. On that table, repeated keys are collapsed only when the sends don't race.

The store also claims a scheduled notification in one write before it's sent, so two processes don't both send it.
