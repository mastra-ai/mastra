---
'@mastra/server': patch
---

Fixed stored agent updates dropping the model list. `PATCH /stored/agents/:storedAgentId` accepted `modelList` and never saved it, so an edited fallback list was lost on every save after the first. The update now saves the list as sent, and an empty `modelList` clears it. Changing only `model` leaves the list as it is. An agent defined in code keeps its list from code unless its editor config sets `model: true`.

Creating or restoring a version of a stored agent now also keeps its model list, and comparing versions shows changes to it.
