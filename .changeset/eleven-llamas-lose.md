---
'@mastra/mongodb': patch
---

The MongoDB store now supports notifications sent with `idempotencyKey`: when several processes send the same key to a thread at the same moment, it stores one record and only one send delivers it. Upgrade this store together with `@mastra/core` to get the guarantee.

With `skipDefaultIndexes: true`, repeated keys are collapsed only when the sends don't race. Create a unique index on `{ threadId: 1, id: 1 }` in the notifications collection to keep the guarantee for concurrent sends.

The store also claims a scheduled notification in one write before it's sent, so two processes don't both send it.
