---
'@mastra/client-js': minor
---

Added `MastraClient.listAgentsLight()`: every agent's `id`, `name`, `description` and `metadata`, typed as `RouteResponse<'GET /agents/list/light'>`, for a list, a picker or a sidebar that reads no more than that. `listAgents()` is unchanged and still answers the full entries, `listAgents(…, partial)` included.
