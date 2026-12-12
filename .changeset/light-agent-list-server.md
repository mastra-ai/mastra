---
'@mastra/server': patch
---

`GET /agents?partial=true` now reports the agent list without building each agent. Stored agents come from their stored configs in one pass, the prompt blocks the list's instructions reference and the skills it uses are read once between all of its agents, and the agents that do have to be built are built a bounded number at a time instead of one after another. A stored agent read that fails now answers an error instead of an empty list.
