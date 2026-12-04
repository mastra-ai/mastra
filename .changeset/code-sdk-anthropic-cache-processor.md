---
'@mastra/code-sdk': patch
---

The main agent now places its Anthropic prompt-cache marks with core's `AnthropicCacheProcessor`, which runs after every other input processor and marks observational memory's context by its hints. The prompt-cache middleware that Mastra Code wraps around Anthropic models no longer finds memory by matching text: it marks only the last system message and the latest message, for subagents, the goal judge and background calls, and keeps any mark already on a message. It counts marks already on the prompt, tool marks and request-level caching, and adds none past Anthropic's limit of four. With a `@mastra/core` release that has no `AnthropicCacheProcessor`, Mastra Code still loads, and Anthropic requests get only the middleware's two marks until `@mastra/core` is updated.
