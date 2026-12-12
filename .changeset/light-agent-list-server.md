---
'@mastra/server': minor
---

`GET /agents?partial=true` now reports the list fields without building each agent: an entry carries the agent's name, description, metadata, instructions, skills and status, and no tools, workflows, memory or model list. It used to be the full list with tool input and output schemas pruned, so a caller that reads `agent.tools` from a partial list now gets `undefined`; call the route without `partial` for the full entries. A light entry also carries no `hasDraft`: a batched read never compares a row's version with a newer draft, so it does not claim one.

Stored agents now come from batched storage reads — one read of the stored rows, one batched read of the versions they resolve with, and one read each of the skills and prompt blocks the whole list shares — instead of a per-agent build that read each agent's tools, workflows, memory and model list to serialize it. A project with a couple of dozen agents took seconds per call; the same list now costs the same few reads whether it holds one agent or a hundred. A row with no published version still resolves with its latest one, one read for that row, which is the store's own stored-agent list resolution. Every stored row is reported whatever its status, so the owner and visibility view the list has always applied is unchanged. The agents that still have to be built — code agents, and stored agents on an editor released before the batched list method — are built a bounded number at a time instead of one after another.

A stored read that fails is still logged and the list answers with the agents it could report; returning an error for it needs its callers to handle one and is tracked separately.
