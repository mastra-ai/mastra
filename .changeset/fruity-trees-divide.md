---
'@mastra/server': patch
---

Fixed stored agent updates dropping the model list. `PATCH /stored/agents/:storedAgentId` validated `modelList` and then never saved it, so a reordered or edited fallback list was lost on every save after the first. The update now saves it in the new version, and an empty `modelList` clears the list so the agent runs on `model` again. An agent defined in code or in an `agents/` folder keeps its list from code unless its editor config sets `model: true`, on create as well as on update.

Reordering or editing a stored agent's live model list (`POST /agents/:agentId/models/reorder` and `POST /agents/:agentId/models/:modelConfigId`) now needs edit access to that agent, as swapping its model already did. Before, anyone with `agents:write` who could run a public stored agent could change its models for every caller.
