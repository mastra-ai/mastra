---
'@mastra/core': minor
'@mastra/inngest': patch
---

Added `durableState` to processors. A durable run can execute its steps in different processes, and a processor's `state` used to start empty in each new one. List the `state` keys a processor needs across steps in `durableState`, and the run carries the values each model step leaves to whichever process runs the next step.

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
