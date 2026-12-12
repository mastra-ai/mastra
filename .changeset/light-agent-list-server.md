---
'@mastra/server': minor
---

`GET /agents?partial=true` now reports just the fields a list, picker or sidebar reads: each entry carries the agent's id, name, description and metadata, and nothing else. It used to be the full list with tool input and output schemas pruned, so a caller that reads `agent.tools` — or instructions, skills, status, workflows, memory or the model list — from a partial list now gets `undefined`; call the route without `partial` for the full entries.

A stored agent is reported from the version the full list shows for it, its latest one, so an author's unpublished edit is what the list shows. The stored rows and those versions are read in one call each through the storage seam `getLatestVersions()`, so the list no longer resolves a version per agent, and the PostgreSQL agent store answers that call with a single query.

Nothing is built to report a stored agent: its instructions are never rendered, the prompt blocks and skills it points at are never read, and its tools, workflows, memory and model list cost nothing. Every stored row is reported whatever its status, so the owner and visibility view the list has always applied is unchanged. The agents that still have to be built — code agents, and stored agents on an editor released before the light list method — are built a bounded number at a time instead of one after another.

The route declares both shapes it can answer: `listAgentsResponseSchema` for the full list and `partialAgentsResponseSchema` for the light one, both exported from `@mastra/server/schemas`, with the generated response type their union.

A stored read that fails is still logged and the list answers with the agents it could report; returning an error for it needs its callers to handle one and is tracked separately.
