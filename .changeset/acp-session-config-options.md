---
'@mastra/acp': minor
---

Added support for ACP session config options, so you can discover and change settings such as reasoning effort before prompting an agent.

```ts
const options = await agent.getConfigOptions();
const effort = options.find(option => option.category === 'thought_level');
if (effort) {
  const updated = await agent.setConfigOption(effort.id, 'low');
}
```

`getAvailableModels()`, `setModel()`, and the `model` option now use the agent's `model` config option when it is advertised, including grouped choices. Agents that only support the legacy model API keep working as before.
