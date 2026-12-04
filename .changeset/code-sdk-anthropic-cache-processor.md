---
'@mastra/code-sdk': patch
---

The main agent now places its Anthropic prompt-cache marks with core's `AnthropicCacheProcessor`, which runs after every other input processor and marks observational memory's context by its hints. Requests that go through the Mastra gateway's Chat Completions route keep their own cache layout and get no processor marks. The prompt-cache middleware that Mastra Code wraps around Anthropic models no longer finds memory by matching text: it marks only the last system message and the latest message, for subagents, the goal judge and background calls, and keeps any mark already on a message. It counts marks already on the prompt, tool marks and request-level caching, and adds none past Anthropic's limit of four. `@mastra/code-sdk` now needs `@mastra/core` 1.88.0 or later. With a 1.88.0 prerelease that has no `AnthropicCacheProcessor` yet, Mastra Code still loads and keeps the middleware's two marks.
