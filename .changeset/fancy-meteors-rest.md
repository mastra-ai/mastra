---
'@mastra/observability': minor
---

Added `estimateModelCost()`. It prices a model call from its token usage with the same prices Mastra uses for its cost metrics. Pass the usage and provider metadata of a model call directly, such as `result.usage` and `result.providerMetadata`. Use it to check your own spending limit right after a call, or to estimate what a model costs before you switch to it.

```ts
import { estimateModelCost } from '@mastra/observability';

const cost = estimateModelCost({
  provider: 'anthropic',
  model: 'claude-opus-5-5',
  usage: { inputTokens: 1000, outputTokens: 500 },
});
// { inputCost: 0.004, outputCost: 0.01, totalCost: 0.014, costUnit: 'USD', partial: false }
```
