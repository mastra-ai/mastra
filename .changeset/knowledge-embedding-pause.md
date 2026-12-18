---
'@mastra/core': minor
---

Added the experimental `pauseOnError` option to `Knowledge.reembed()`. Return `true` to pause on a selected embedding error before the SDK retries it. For example, pause when the provider rejects an input:

```ts
const result = await knowledge.reembed({
  pauseOnError: error =>
    error instanceof Error && 'statusCode' in error && error.statusCode === 422,
})
```

If `result.paused` is true, save `result.nextCursor`. After you address the error, pass it as `cursor` with the same scope and predicate. HTTP 429 keeps its normal retry and `rateLimited` behavior. Without the option, behavior stays the same.
