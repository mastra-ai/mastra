---
'@mastra/core': minor
---

Added an experimental option to pause a Knowledge backfill when the embedder returns HTTP 402. Existing calls keep their behavior.

```ts
const result = await knowledge.reembed({ pauseOnPaymentRequired: true })
```

If `result.paymentRequired` is true, save `result.nextCursor`. After funding, pass it as `cursor` with the same scope and option. Only this call runs embedding batches one at a time.
