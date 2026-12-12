---
'@mastra/server': minor
---

Added `fields=summary` to `GET /agents`: a list of the fields a list, a picker or a sidebar reads, where an entry carries the agent's `id`, `name`, `description` and `metadata` and nothing is built to answer it. No instructions, tools, workflows, memory or model list are read, no prompt block or skill is resolved, and a stored agent is reported from the version the full list shows for it (its latest, draft included), with the row's metadata.

`partial=true` is unchanged: it still answers the full entries with the tool schemas left out. `fields=summary` is its own mode, and a request that asks for both is answered with the summary.

The route's declared response stays the full list, so `RouteResponse<'GET /agents'>` is unchanged for existing consumers; the summary shape is exported on its own as `agentSummariesResponseSchema`. A read of the stored agents that fails is still logged and the list answers with the agents it could report.
