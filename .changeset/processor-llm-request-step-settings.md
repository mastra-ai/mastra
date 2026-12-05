---
'@mastra/core': minor
---

`processLLMRequest` now receives the `tools`, `activeTools` and `providerOptions` the model call sends. These are the final values, after every `processInputStep` and `prepareStep` change, so a processor can shape the prompt around what the call really sends. When native structured output drops the tools under `toolChoice: 'none'`, `tools` is empty.

```ts
import type { Processor } from '@mastra/core/processors';

const processor: Processor = {
  id: 'log-tools',
  processLLMRequest({ activeTools, providerOptions }) {
    console.log(activeTools, providerOptions?.anthropic);
  },
};
```
