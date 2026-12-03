---
'@mastra/editor': minor
---

Each model in a stored agent's `modelList` now thinks at the level saved on its entry. The editor turns the entry's `thinkingLevel` into that model's provider options when it builds the agent, so one model can think at `high` while its fallback does not think at all.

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
