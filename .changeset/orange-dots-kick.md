---
'@mastra/core': minor
---

Added `thinkingLevel` (`off`, `low`, `medium`, `high`, `xhigh` or `max`) to agent calls and to each entry of an agent's model list. Mastra turns the level into the options each model's own provider reads, at the moment that model is called. A fallback gets its own form of the level, and a model that can't reason gets nothing.

```ts
const agent = new Agent({
  id: 'release-notes',
  name: 'Release notes',
  instructions: 'Be brief.',
  model: [
    { model: 'openai/gpt-6.2-sol', thinkingLevel: 'high' },
    { model: 'anthropic/claude-opus-5', thinkingLevel: 'low' },
  ],
});

await agent.generate('Summarize the release.'); // each model at its own level
await agent.generate('Summarize the release.', { thinkingLevel: 'off' }); // no level for this call
```

A level on the call wins over the levels in the list.

Also fixed thinking levels being dropped for OpenAI, Anthropic and Google models routed through the Mastra gateway. `thinkingProviderOptions` takes the model's catalog entry as an optional third argument and asks a gateway model to think only when that entry says it can.
