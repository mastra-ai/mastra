---
'@mastra/core': patch
---

Fixed `webSearchTool` failing on Mastra Gateway models from providers without a native web search tool, such as DeepSeek. Agents using such a model threw "The built-in webSearchTool supports OpenAI, Anthropic, Google, and xAI models" on every run. These models now use the gateway's own web search, which works for any tool-calling model. This includes models returned by `MastraGateway.resolveLanguageModel()` and passed to an agent directly, which previously failed for every provider. Models called directly through a provider without native web search still fail with the same error.
