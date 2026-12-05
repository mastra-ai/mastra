---
'@mastra/core': minor
---

`processLLMRequest` now receives the `tools`, `activeTools` and `providerOptions` the model call sends. These are the final values, after every `processInputStep` and `prepareStep` change, so a processor can shape the prompt around what the call really sends.

```ts
const processor: Processor = {
  id: 'log-tools',
  processLLMRequest({ activeTools, providerOptions }) {
    console.log(activeTools, providerOptions?.anthropic);
  },
};
```
