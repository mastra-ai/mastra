---
'@mastra/core': minor
---

Batched page chunks and notes during Knowledge re-embedding and grouped chunks when reconciling a page. Completed batches survive pauses. `reembed()` can report isolated rejected inputs to `onRejectedInput` for keyword-only handling instead of blocking activation.

```ts
await knowledge.reembed({
  onRejectedInput: ({ kind, id }) => console.warn(`Keyword-only ${kind}: ${id}`),
});
```
