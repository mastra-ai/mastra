---
'@mastra/core': patch
---

Fixed thinking levels being dropped for OpenAI, Anthropic and Google models routed through the Mastra gateway. `thinkingProviderOptions('mastra/openai/gpt-6.2-sol', 'high')` now also returns OpenRouter's `reasoning: { effort }`, the only reasoning field the gateway's chat endpoint reads, so the level now reaches these models instead of being ignored.

A `max` level now asks OpenRouter and the gateway for `xhigh`, the highest effort their `reasoning` field accepts, instead of a value they reject. Native provider options still carry `max`.
