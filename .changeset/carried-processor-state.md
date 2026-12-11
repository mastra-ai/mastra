---
'@mastra/core': minor
'@mastra/inngest': patch
---

Added `durableState` to processors. A durable run can execute its steps in different processes, and a processor's `state` used to start empty in each new one. List the `state` keys a processor needs across steps in `durableState`, and the run carries their values to whichever process runs the next step.

```ts
class WordCounter implements Processor {
  id = 'word-counter';
  durableState = ['wordCount'];

  async processOutputStream({ part, state }) {
    state.wordCount ??= 0;
    if (part.type === 'text-delta') state.wordCount += part.payload.text.split(/\s+/).length;
    return part;
  }
}
```

`TokenLimiterProcessor` uses it, so a durable run's output limit counts every step's text even when the steps ran in different processes. Before, a step in another process started counting from zero and could stream text past the limit.
