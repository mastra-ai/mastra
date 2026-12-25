---
'@mastra/core': patch
---

Fixed `ModelSelectionProcessor` choosing a model again when a durable agent run continues in another process. It now applies the model it chose on every step, including steps that run in a process that didn't classify the request, without classifying again. The decision crosses in the processor's `durableState` as the choice name, or as the model ID a `select` callback returned, so two runs sharing a request context keep their own decisions. A model instance returned by `select` can't cross, so those steps keep using the agent's configured model. Steps ignore a carried decision the processor couldn't have made: a choice that isn't one of its own, or a model ID when it has no `select` callback. Once a run falls back from the chosen model, steps in other processes don't select it again either.
