---
'@mastra/core': minor
'@mastra/playground-ui': patch
---

Added `thinkingProviderOptions` to `@mastra/core/llm/reasoning`, turning a model id and thinking level into provider options. Managed-agent sessions now store the picked model and thinking level on the thread and send them with every message, so the model picker, `/model` and `/think` work there.
