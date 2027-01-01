---
'@mastra/server': patch
---

Fixed saves through `POST /stored/agents` and `PATCH /stored/agents/:storedAgentId` letting an agent's `model` and `modelList` name different first models. Changing `model` now moves that model to the front of the list, and turns its entry on or adds it when needed. Changing which enabled entry comes first now updates `model`. Agents defined in code and agents with a conditional `model` are unchanged.
