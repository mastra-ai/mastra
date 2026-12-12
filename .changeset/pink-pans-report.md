---
'@mastra/pg': patch
---

The PostgreSQL store now supports notifications sent with `idempotencyKey`: when several processes send the same key to a thread at the same moment, it stores one record and only one send handles it. Upgrade this store together with `@mastra/core` to get the guarantee.

Some older tables have no primary key on `("threadId", "id")`, because they hold duplicate rows or the database role can't alter them. On those tables, repeated keys are collapsed only when the sends don't race, a `failed` keyed notification is returned as a duplicate instead of being sent again, and the store logs a warning. To restore the guarantee, remove the duplicate rows, have the table owner add the primary key on `("threadId", "id")`, and restart the store. A store instance that found the key missing keeps using the fallback until it restarts.
