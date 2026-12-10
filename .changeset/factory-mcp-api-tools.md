---
'@mastra/factory': minor
---

The Factory's MCP endpoint now offers its HTTP API as tools: one per route of the API contract, covering boards, intake routes and order, the project and its environment, sandbox variables, decisions, the run queue, attention items and skills. For example, `factory_board_catalog` lists the installed boards and `factory_intake_route_create` adds an intake route.

Each tool runs the route as the signed-in caller, with the access they have in the Factory UI: a viewer is offered the lookups, and settings stay with admins. New API routes become tools without further changes.
