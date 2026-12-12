---
'@mastra/server': minor
---

`GET /agents?partial=true` now reports the list fields without building each agent: an entry carries the agent's name, description, metadata, instructions, skills, status and whether a newer version exists, and no tools, workflows, memory or model list. It used to be the full list with tool input and output schemas pruned, so a caller that reads `agent.tools` from a partial list now gets `undefined`; call the route without `partial` for the full entries.

A stored agent is reported from its latest stored version — the version the route's own stored-agent path builds, so an author's unpublished edit is what the list shows — read with batched storage reads: one read of the stored rows, one batched read of those versions, and one read each of the skills and prompt blocks the whole list shares. Nothing is built to report a stored agent, so its tools, workflows, memory and model list cost nothing; a project with a couple of dozen agents that took seconds per call now costs the same few reads whether the list holds one agent or a hundred. Every stored row is reported whatever its status, so the owner and visibility view the list has always applied is unchanged. The agents that still have to be built — code agents, and stored agents on an editor released before the batched list method — are built a bounded number at a time instead of one after another.

The route declares both shapes now: `listAgentsResponseSchema` for the full list and `partialAgentsResponseSchema` for the light one, both exported from `@mastra/server/schemas`, with the generated response type their union.

A stored read that fails is still logged and the list answers with the agents it could report; returning an error for it needs its callers to handle one and is tracked separately.
