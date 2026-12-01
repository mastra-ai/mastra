---
'@mastra/playground-ui': patch
---

Raised the `@mastra/core` peer floor to 1.87.0. The Factory session view's thinking level and model fallback code now imports `@mastra/core/llm/reasoning`, which first ships in that release, so older core versions would fail to load it.
