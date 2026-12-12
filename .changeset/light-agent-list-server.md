---
'@mastra/server': minor
---

Added `GET /agents/list/light`: the fields a list, a picker or a sidebar reads — an agent's `id`, `name`, `description` and `metadata` — for code-defined and stored agents alike, with nothing built to answer it. No instructions, tools, workflows, memory or model list are read, no prompt block or skill is resolved, and the stored agents are read in one pass and resolved with their latest version in one batched read of those versions. The route takes two path segments, so no agent id is reserved: `GET /agents/light` and `GET /agents/list` still answer the details of agents with those ids.

`GET /agents` is unchanged, `partial=true` included: it still answers the full entries with the tool schemas left out, and `RouteResponse<'GET /agents'>` still describes a map of full agent entries. A read of the stored agents that fails is still logged and the list answers with the agents it could report.

With a `@mastra/core` from before `getLatestVersions`, the light list still reports each stored agent from its latest version. It resolves them one at a time, as the full list does, so the single batched read needs a `@mastra/core` that includes this release.
