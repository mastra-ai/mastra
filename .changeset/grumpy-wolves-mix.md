---
'@mastra/editor': minor
---

Stored agents now run on their saved model list. Before, an agent saved with a `modelList` (from Studio, or by cloning a code agent that has fallbacks) only ever called its first model, so a failing model never fell back to the next one. The agent now tries the list in order, skips entries that are turned off, and sends each model the thinking level saved on its entry.

```ts
await client.createStoredAgent({
  id: 'release-notes',
  name: 'Release notes',
  instructions: 'Be brief.',
  model: { provider: 'openai', name: 'gpt-6-luna' },
  modelList: [
    { id: 'primary', provider: 'openai', modelId: 'gpt-6-luna', enabled: true, maxRetries: 1 },
    { id: 'fallback', provider: 'openai', modelId: 'gpt-6.2-sol', enabled: true, maxRetries: 0, thinkingLevel: 'high' },
  ],
});
```
