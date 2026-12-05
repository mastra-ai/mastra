---
'@mastra/memory': minor
'@mastra/core': patch
---

Added `observation.observeReasoning` to Observational Memory. Set it to `false` to stop sending assistant reasoning to the Observer. Reasoning reaches the Observer as a `Reasoning:` line in the conversation history it reads, so the Observer can record the assistant's own thinking as something the user said. On long tool-calling runs, reasoning can also be most of the Observer's input tokens. With `false`, context from other threads of the same resource leaves out reasoning too. The default stays `true`, so nothing changes unless you set it. In v2 this option will be removed and reasoning will always be left out of the Observer's input.

```ts
new Memory({
  options: {
    observationalMemory: {
      observation: { observeReasoning: false },
    },
  },
});
```
