---
'@mastra/memory': minor
'@mastra/core': minor
---

Added `observation.tokenCounting.apiKeys` to Observational Memory. When you set a key for OpenAI, Anthropic or Google, Observational Memory counts that provider's image and PDF attachments with the provider's token-count endpoint instead of estimating them locally. A key set here takes precedence over the provider's environment variable. If the call fails or times out, Observational Memory uses the local estimate.

```ts
new Memory({
  options: {
    observationalMemory: {
      observation: {
        tokenCounting: { apiKeys: { openai: process.env.MY_OPENAI_KEY } },
      },
    },
  },
});
```
