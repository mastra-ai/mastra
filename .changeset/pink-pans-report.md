---
'@mastra/pg': patch
---

The PostgreSQL store now supports notifications sent with `idempotencyKey`: when several processes send the same key to a thread at the same moment, it stores one record and only one send delivers it. Upgrade this store together with `@mastra/core` to get the guarantee.

The store also claims a scheduled notification in one write before it's sent, so two processes don't both send it.
