---
'@mastra/core': patch
---

Fixed thinking levels being dropped for OpenAI, Anthropic and Google models routed through the Mastra gateway. Pass the model's catalog entry as the third argument, and `thinkingProviderOptions` returns OpenRouter's `reasoning: { effort }`, the only reasoning field the gateway's chat endpoint reads:

```ts
import { getModelReasoningOptions } from '@mastra/core/llm';
import { thinkingProviderOptions } from '@mastra/core/llm/reasoning';

const model = 'mastra/openai/gpt-6.2-sol';
thinkingProviderOptions(model, 'high', getModelReasoningOptions(model));
// { openrouter: { reasoning: { effort: 'high' } } }
```

The gateway refuses `reasoning` for a model that cannot reason. For any `mastra/` model whose entry is missing or lists no reasoning, the result is now `undefined`, including providers such as DeepSeek that were asked without an entry before. Models called directly keep their provider's own options.

`getModelReasoningOptions` now also finds gateway models under OpenRouter's ids, such as `mastra/anthropic/claude-opus-4.6`. It returned `undefined` for them before.
