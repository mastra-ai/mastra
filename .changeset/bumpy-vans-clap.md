---
'@mastra/core': minor
---

Added automatic Mastra Gateway routing for language models when only `MASTRA_GATEWAY_API_KEY` is configured. Direct provider credentials and custom endpoints keep their existing routes. Gateway now uses its live catalog without `MASTRA_GATEWAY_VERSION`.

```ts
// Before, or to select Gateway when both keys are set
const explicit = new Agent({ ...config, model: 'mastra/openai/gpt-6.2-sol' });

// With only MASTRA_GATEWAY_API_KEY set
const automatic = new Agent({ ...config, model: 'openai/gpt-6.2-sol' });
```
