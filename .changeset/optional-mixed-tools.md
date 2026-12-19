---
'@mastra/core': patch
---

Keep optional tool arguments optional when an AI SDK v5 OpenAI request mixes strict and non-strict tools. Previously, one strict tool could cause the model to fill unrelated optional fields with invented values.

The provider uses one strict setting. Mastra now enables it only when every function tool sets `strict: true`. In mixed requests, strict tools keep their prepared schemas and local validation, but the provider does not enforce strict generation. An explicit `providerOptions.openai.strictJsonSchema` setting still applies to all tools and structured output.
