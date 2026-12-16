---
'@mastra/code-sdk': patch
---

Mastra Code now places every Anthropic prompt-cache mark with core's `AnthropicCacheProcessor` and no longer wraps Anthropic models in its own prompt-cache middleware. The main agent, subagents and the goal judge mark the conversation with a 1-hour TTL. The memory Observer and Reflector, and other one-shot calls, mark only their system prompt with a 5-minute TTL, because their latest message is never sent again. Calls through the Mastra gateway with a project key send no message or part cache marks, because that gateway rewrites the prompt and owns the cache layout; tool marks and request-level caching still pass through. Organization-key gateway calls keep the processor's marks.
