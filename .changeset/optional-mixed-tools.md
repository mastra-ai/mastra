---
'@mastra/core': patch
---

In mixed AI SDK v5 OpenAI requests, one strict tool no longer forces other tools to require optional arguments. Strict tools keep their prepared schemas and local validation.

Mastra infers strict mode from tools only when every function tool sets `strict: true`. Native OpenAI structured output also enables strict mode for the whole request, even with mixed tools, when you use a fixed object schema without JSON prompt injection. An explicit `providerOptions.openai.strictJsonSchema` setting takes precedence.
