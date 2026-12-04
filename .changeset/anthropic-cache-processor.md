---
'@mastra/core': minor
---

Added `AnthropicCacheProcessor`, an input processor that places Anthropic prompt-cache marks so an agent reads its instructions, memory and conversation back from the cache on each step instead of paying for them again.

```ts
import { Agent } from '@mastra/core/agent';
import { AnthropicCacheProcessor } from '@mastra/core/processors';

const agent = new Agent({
  id: 'support',
  instructions: 'You help customers.',
  model: 'anthropic/claude-sonnet-4-5',
  inputProcessors: [new AnthropicCacheProcessor({ ttl: '1h' })],
});
```

It marks the last system message, the latest message, the system message before observational memory's context, and the last observation chunk, in that order, while the request has fewer than four marks (Anthropic's limit), counting the tools' own marks, request-level caching and marks already on the prompt. It places the memory marks where observational memory hints them (`providerOptions.mastra.cacheBoundary` with `boundaryName`), and otherwise finds memory's context by the messages memory tagged. `ttl` is `'5m'` or `'1h'` (default `'1h'`). The marks apply to one model call only and are never stored. Requests to other providers are unchanged.
