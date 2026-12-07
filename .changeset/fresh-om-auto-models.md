---
'@mastra/memory': minor
---

Updated observational memory's default and `'auto'` models to current low-cost models.

| Provider                      | Previous                     | New                          |
| ----------------------------- | ---------------------------- | ---------------------------- |
| Google (default and `'auto'`) | `google/gemini-2.5-flash`    | `google/gemini-3.8-flash`    |
| Anthropic (`'auto'`)          | `anthropic/claude-haiku-4-5` | `anthropic/claude-haiku-5-5` |
| DeepSeek (`'auto'`)           | `deepseek/deepseek-v4-flash` | `deepseek/deepseek-flash`    |

OpenAI stays on `openai/gpt-6-luna`. Explicitly configured models are unchanged. To keep a previous model, set it explicitly or override it with `autoModels`:

```ts
new Memory({
  options: {
    observationalMemory: {
      model: 'auto',
      autoModels: { google: 'google/gemini-2.5-flash' },
    },
  },
});
```
