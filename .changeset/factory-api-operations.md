---
'@mastra/factory': patch
---

The Factory's HTTP API routes and the matching MCP tools on `/api/mcp` now run the same handler, so both answer and refuse alike. Each route declares the access it needs and whether it changes or removes anything; MCP tool visibility and the `readOnlyHint` and `destructiveHint` hints come from those declarations. The API and the tools offered are unchanged.
