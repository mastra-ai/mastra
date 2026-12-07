---
'@mastra/memory': minor
---

Updated observational memory's default and `'auto'` models to current low-cost models.

| Provider                      | Previous                     | New                          |
| ----------------------------- | ---------------------------- | ---------------------------- |
| Google (default and `'auto'`) | `google/gemini-2.5-flash`    | `google/gemini-3.8-flash`    |
| Anthropic (`'auto'`)          | `anthropic/claude-haiku-4-5` | `anthropic/claude-haiku-5-5` |
| DeepSeek (`'auto'`)           | `deepseek/deepseek-v4-flash` | `deepseek/deepseek-flash`    |

The new Google default starts Reflector compression at level 1 instead of level 2. Pin `google/gemini-2.5-flash` to keep level 2.

OpenAI stays on `openai/gpt-6-luna`. Explicitly configured models are unchanged. To keep a previous model everywhere, set it explicitly as `model`. To keep `'auto'` but swap the low-cost pick it makes, use `autoModels`:

```ts
// Always use the previous Google default
new Memory({ options: { observationalMemory: { model: 'google/gemini-2.5-flash' } } });

// Keep 'auto', but pick the previous Google model when it chooses Gemini
new Memory({
  options: {
    observationalMemory: {
      model: 'auto',
      autoModels: { google: 'google/gemini-2.5-flash' },
    },
  },
});
```

The default Observer and Reflector provider options now send `thinkingLevel: 'low'` to Gemini, because Gemini 3 models deprecate `thinkingBudget`. When the Observer or Reflector runs on a Gemini 2.x model, the previous budgets (215 and 1024) are still sent. Provider options you set yourself are passed through unchanged.
