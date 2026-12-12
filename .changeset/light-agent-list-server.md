---
'@mastra/server': minor
---

Added `fields=summary` to `GET /agents`: a list of the fields a list, a picker or a sidebar reads, where an entry carries the agent's `id`, `name`, `description` and `metadata` and nothing is built to answer it. No instructions, tools, workflows, memory or model list are read, no prompt block or skill is resolved, and the stored rows are read in one pass with the versions they resolve with.

`partial=true` is unchanged: it still answers the full entries with the tool schemas left out. `fields=summary` is its own mode, and a request that asks for both is answered with the summary.

The route declares both shapes it can answer — `listAgentsResponseSchema` for the full list and `agentSummariesResponseSchema` for the summary list — so the route contract, the OpenAPI output and the generated route types describe what a caller receives. A read of the stored agents that fails is still logged and the list answers with the agents it could report.
