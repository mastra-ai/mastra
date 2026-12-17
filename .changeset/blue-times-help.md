---
'@mastra/factory': minor
---

Added `factory_tool_catalog` to the Factory MCP server. It lists every tool Factory sessions get, with the ids board phases use to grant them, and says why any are missing. MCP clients can now look up valid tool ids before editing a board with `factory_board_create` or `factory_board_replace`.
