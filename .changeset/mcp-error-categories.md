---
'@mastra/core': patch
'@mastra/mcp': patch
---

Errors from tools and MCP servers no longer blame the caller by default. A tool that throws used to be wrapped in a `TOOL_EXECUTION_FAILED` error with category `USER` every time, so traces and error dashboards showed a timeout or a crash as a caller mistake. Now the wrapper keeps the category of a `MastraError` the tool threw (for example `THIRD_PARTY`), and uses `UNKNOWN` for any other error. `MCPServer` does the same for failed tool results and task attempts, and reports a failure to handle an HTTP request as `SYSTEM`.

When a `tools/call` request is rejected because its arguments don't match the tool's input schema, the request span now records an `MCP_SERVER_TOOL_INVALID_INPUT` error with category `USER` and the paths of the invalid fields, the same error an in-process `executeTool` call already throws. Before, the span only showed a generic failure with the error text.
