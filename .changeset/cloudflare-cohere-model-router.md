---
'@mastra/core': minor
---

Added string-based model IDs for Cloudflare AI Gateway and Cohere in the model router, using the same format as existing gateways like Netlify, OpenRouter, and Azure OpenAI. For example, use `cloudflare-ai-gateway/anthropic/claude-haiku-4.5` with `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_GATEWAY_ID`, and `CLOUDFLARE_API_TOKEN`, or `cohere/command-a-03-2025` with `COHERE_API_KEY`.
