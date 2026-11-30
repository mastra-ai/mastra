---
'@mastra/code-sdk': patch
---

Raised the `@mastra/core` peer floor to 1.87.0. The thinking and model fallback helpers now import `@mastra/core/llm/reasoning`, which first ships in that release, so older core versions would fail to load them.
