---
'@mastra/core': patch
'@mastra/mcp': patch
---

Errors from tools and MCP servers no longer blame the caller by default. A tool that throws used to be wrapped in a `TOOL_EXECUTION_FAILED` error with category `USER` every time, so traces and error dashboards showed a timeout or a crash as a caller mistake. Now the wrapper keeps the category of a `MastraError` the tool threw (for example `THIRD_PARTY`), and uses `UNKNOWN` for any other error. A tool that returns an `{ isError: true }` result (such as a remote MCP tool) is recorded as `TOOL_RESULT_ERROR` with category `UNKNOWN` instead of `USER`. `MCPServer` does the same for failed tool results and task attempts, and reports a failure to handle an HTTP request as `SYSTEM`.

When an MCP tool call is rejected because its arguments (or its resume data) don't match the tool's schema, the request span now records an `MCP_SERVER_TOOL_INVALID_INPUT` error with category `USER` and the paths of the invalid fields, for plain tools, agents and workflows, whether or not the call runs as a task. A tool whose own output fails its output schema is recorded as `MCP_SERVER_TOOL_INVALID_OUTPUT` with category `SYSTEM`. Before, the span only showed a generic failure with the error text.
