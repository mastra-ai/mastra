---
'@mastra/memory': minor
---

Added `inputProcessors` to observational memory's `observation` and `reflection` options. The processors run on the Observer's and the Reflector's model calls, for example to cache their system prompts, which stay the same across calls and threads.

```ts
import { Memory } from '@mastra/memory';
import { AnthropicCacheProcessor } from '@mastra/core/processors';

const cache = new AnthropicCacheProcessor({ ttl: '5m', scope: 'system' });

const memory = new Memory({
  options: {
    observationalMemory: {
      model: 'anthropic/claude-haiku-5-5',
      observation: { inputProcessors: [cache] },
      reflection: { inputProcessors: [cache] },
    },
  },
});
```

Both default to none.
