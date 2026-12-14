---
'@mastra/memory': minor
'@mastra/core': minor
---

Observational Memory now counts image and PDF attachments with the provider's token-count endpoint using the key your main model already uses. This works for OpenAI, Anthropic and Google models given as a Mastra model ID (for example `'openai/gpt-5'`). Before, the endpoint ran only when the provider's environment variable was set, so keys passed in code always fell back to the local estimate.

To count with a different key, set `observation.tokenCounting.apiKeys`:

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

If a count call fails or times out, Observational Memory uses the local estimate. Models behind `mastra/` and `openrouter/` always use the local estimate, and so do models with a custom `url` or a `<PROVIDER>_BASE_URL`.
