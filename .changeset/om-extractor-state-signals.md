---
'@mastra/memory': minor
---

Added `observationalMemory.stateSignals`. When it's on, Observational Memory gives the agent the current task, suggested response and custom extractor values as a state signal in the conversation, instead of as sections at the end of the system prompt. When the Observer updated these values, the sections changed the system prompt and invalidated any prompt cache placed after them. With `stateSignals`, an update to these values leaves the system prompt unchanged; it still changes when the observation log changes. This also works when you add `ObservationalMemoryProcessor` to the agent yourself. Memory can't read the engine of an `ObservationalMemoryProcessor` inside a processor workflow, so such a processor with `stateSignals` refuses to run instead of dropping the values. Off by default.

```ts
const memory = new Memory({
  options: {
    observationalMemory: {
      model: 'google/gemini-2.5-flash',
      stateSignals: true,
    },
  },
});
```
