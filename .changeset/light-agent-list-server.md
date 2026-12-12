---
'@mastra/server': minor
---

`GET /agents?partial=true` now reports the list fields without building each agent: an entry carries the agent's name, description, metadata, instructions, skills and status, and no tools, workflows, memory or model list. It used to be the full list with tool input and output schemas pruned, so a caller that reads `agent.tools` from a partial list now gets `undefined`; call the route without `partial` for the full entries. Stored agents come from their stored configs in one pass, and the prompt blocks the list's instructions reference and the skills it uses are read once between all of its agents rather than once per reference, which is what made the route take seconds on a project with a couple of dozen agents. The agents that still have to be built are built a bounded number at a time instead of one after another, and a stored agent read that fails now answers an error instead of an empty list.
