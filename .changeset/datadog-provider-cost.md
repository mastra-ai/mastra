---
'@mastra/datadog': minor
---

Datadog now shows the cost your model provider charged for each model call. When a provider reports the cost of a request, as OpenRouter and Vercel AI Gateway do, the exporter sends it as `total_cost` on the LLM span, and Datadog uses it instead of its own price estimate. Model calls without a reported cost keep Datadog's estimate. Fixes [#33482](https://github.com/mastra-ai/mastra/issues/33482).
