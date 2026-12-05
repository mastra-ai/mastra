---
'@mastra/mcp': minor
---

Added `suspendOnInput` to the experimental MCP client `tasks` option. Set `tasks: { suspendOnInput: false }` for apps that can't resume a suspended tool call: a task that needs input then fails the agent or workflow tool call with `MCP_CLIENT_TOOL_TASK_INPUT_UNHANDLED` instead of suspending it.
