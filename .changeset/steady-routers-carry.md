---
'@mastra/core': patch
---

Fixed `ModelSelectionProcessor` and `TokenLimiter` losing their run state when a durable agent run continues in another process.

- `ModelSelectionProcessor` now applies the model it chose on every step, including steps that run in a process that didn't classify the request, without classifying again. The decision crosses in the run's request context as the choice name, or as the model ID a `select` callback returned. A model instance returned by `select` can't cross, so those steps keep using the agent's configured model.
- `TokenLimiter` with `countMode: 'cumulative'` now counts the run's earlier answers when it continues the run in another process, instead of starting again from zero.
