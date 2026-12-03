---
'@mastra/core': patch
---

Fixed thinking levels being dropped for OpenAI, Anthropic and Google models routed through the Mastra gateway. Pass the model's catalog entry as the third argument, and `thinkingProviderOptions` now also returns OpenRouter's `reasoning: { effort }`, the only reasoning field the gateway's chat endpoint reads:

```ts
import { getModelReasoningOptions } from '@mastra/core/llm';
import { thinkingProviderOptions } from '@mastra/core/llm/reasoning';

const model = 'mastra/openai/gpt-6.2-sol';
thinkingProviderOptions(model, 'high', getModelReasoningOptions(model));
// { openai: { reasoningEffort: 'high' }, openrouter: { reasoning: { effort: 'high' } } }
```

The gateway is asked only when the entry says the model can reason, because it refuses `reasoning` for a model that cannot. Without an entry, the result is unchanged.

A `max` level now asks OpenRouter and the gateway for `xhigh`, the highest effort their `reasoning` field accepts. Native provider options still carry `max`.
