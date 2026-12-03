---
'@mastra/core': patch
---

Fixed `webSearchTool` failing on Mastra Gateway chat-endpoint models from providers without a native web search tool, such as DeepSeek. These models threw "The built-in webSearchTool supports OpenAI, Anthropic, Google, and xAI models" when the agent prepared its tools; durable agents logged it and ran the turn without any tools. Models returned by `MastraGateway.resolveLanguageModel()` for the chat endpoint and passed to an agent directly hit the same error for every provider. All of these now use the gateway's own web search, which works for any tool-calling model on that endpoint. Anthropic models on a gateway OAuth connection keep the native Anthropic web search. Models called directly through a provider without native web search still raise the same error.
