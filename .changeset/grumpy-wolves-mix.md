---
'@mastra/editor': minor
---

Each model in a stored agent's `modelList` now thinks at the level saved on its entry. One model can think at `high` while its fallback does not think at all. This needs the `@mastra/core` release that adds `thinkingLevel`; an older one ignores the level.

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

The same applies to a code-defined agent that lets the editor own its list with `editor: { model: true }`. The saved level wins over the one set in code, and an entry saved without a level keeps the code's.
