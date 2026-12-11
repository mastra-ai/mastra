---
'@mastra/factory': minor
---

The Factory's MCP endpoint now offers its HTTP API as tools: one per route of the API contract, covering boards, intake routes and order, the project and its environment, sandbox variables, decisions, the run queue, attention items and skills. For example, `factory_board_catalog` lists the installed boards and `factory_intake_route_create` adds an intake route:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "factory_board_catalog", "arguments": {} } }
```

Listing, creating and deleting projects aren't offered, nor routes an existing Factory tool already covers, such as listing and moving work items.

Each tool runs the same handler as its API route, as the signed-in caller, with the access they have in the Factory UI: viewers are offered lookups, and tools for settings only admins may change are offered to admins only. Every route declares the access it needs and whether it changes or removes anything, and the tools' `readOnlyHint` and `destructiveHint` come from that. Routes added to the API contract later become tools without further changes.
