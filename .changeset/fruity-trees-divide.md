---
'@mastra/server': patch
---

Fixed stored agent updates dropping the model list. `PATCH /stored/agents/:storedAgentId` validated `modelList` and then never saved it, so a reordered or edited fallback list was lost on every save after the first. The update now saves it in the new version, and an empty `modelList` clears the list so the agent runs on `model` again. Creating or restoring a version of a stored agent also keeps its model list, and comparing versions shows changes to it. An agent defined in code or in an `agents/` folder keeps its list from code unless its editor config sets `model: true`, on create as well as on update.

For an agent that only exists as a stored record, a save also keeps `model` and the first entry of `modelList` naming the same model, keeping whichever one the save changed. Reordering the list makes its new first entry the `model`, and changing `model` moves it to the front of the list and turns its entry on if it was off:

```ts
// saved: model gpt-6-luna, modelList [gpt-6-luna, gpt-6.2-sol]
await client.getStoredAgent('release-notes').update({ model: { provider: 'openai', name: 'gpt-6.2-sol' } });
// saved: model gpt-6.2-sol, modelList [gpt-6.2-sol, gpt-6-luna]
```

Creating an agent applies the same rule: if `model` and `modelList` disagree, the list's first entry becomes the `model`. This works the same with or without an editor configured.

An update no longer drops a saved `skillsFormat`. When two updates race for the same version, the second one now builds on the first instead of overwriting its changes.

Reordering or editing a stored agent's models in Studio's **Models** panel (`POST /agents/:agentId/models/reorder` and `POST /agents/:agentId/models/:modelConfigId`) now saves a draft, which goes live when you publish it. It needs edit access to the agent and the `stored-agents:write` permission, like `PATCH /stored/agents/:storedAgentId`.
