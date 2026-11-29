---
'@mastra/code-sdk': minor
---

Added `thinkingProviderOptions`, which turns a thinking level into the provider options a model needs for it, for Anthropic, OpenAI, Google and the routed providers. Use it when you pass thinking per request, such as in a stream's `providerOptions`, instead of wrapping the model.

```ts
import { thinkingProviderOptions } from '@mastra/code-sdk/providers/thinking-provider-options';

thinkingProviderOptions('openai/gpt-6.1-sol', 'high');
// { openai: { reasoningEffort: 'high' } }
```
