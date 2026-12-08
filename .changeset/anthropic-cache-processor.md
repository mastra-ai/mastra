---
'@mastra/core': minor
---

Added `AnthropicCacheProcessor`, an input processor that places Anthropic prompt-cache marks so an agent reads its instructions, memory and conversation back from the cache on each step instead of paying for them again.

```ts
import { Agent } from '@mastra/core/agent';
import { AnthropicCacheProcessor } from '@mastra/core/processors';

const agent = new Agent({
  id: 'support',
  name: 'Support agent',
  instructions: 'You help customers.',
  model: 'anthropic/claude-sonnet-5-5',
  inputProcessors: [new AnthropicCacheProcessor({ ttl: '1h' })],
});
```

It marks the last system message, the latest message, the system message before observational memory's context, and the last observation chunk, in that order, while the request has fewer than four marks (Anthropic's limit), counting the tools' own marks, request-level caching and marks already on the prompt. It places the memory marks where observational memory hints them (`providerOptions.mastra.cacheBoundary` with `boundaryName`), and otherwise finds memory's context by the messages memory tagged. `ttl` is `'5m'` or `'1h'` (default `'1h'`); a mark that follows an existing 5-minute mark is written with 5 minutes, because Anthropic rejects a 1-hour mark after a 5-minute one, and such a mark is left out when an existing 1-hour mark comes after it. With request-level caching on, it leaves the latest message to that caching, which marks the last block itself. Marks on tools the step does not send take no slot. It reads the tools and request-level caching the call finally sends, after any `prepareStep` change. On Chat Completions routes (provider ids ending in `.chat`, such as OpenRouter), core merges the leading system messages into one, so only the last system message and the latest message are marked. The marks apply to one model call only and are never stored. Requests to other providers are unchanged.
