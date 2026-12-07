---
'@mastra/core': patch
---

Fixed `runEvals` rejecting multi-turn agent evals that only put `gates` or `scorers` on individual turns. Calls like the per-turn example from the multi-turn evals docs now type-check without a top-level `gates` or `scorers` array, matching what already worked at runtime.

```ts
await runEvals({
  target: agent,
  data: [{ turns: [{ input: 'Where is order 1002?', gates: [toolCalled] }] }],
});
```
