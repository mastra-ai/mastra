---
'@mastra/core': patch
---

Tools that return `{ isError: true }` (for example MCP tool errors) are now recorded as failed tool calls. The tool span ends with an `error` outcome, `success: false` and error info, so `mastra_tool_duration_ms` is labeled `status: error`, and `tool_end` / `subagent_tool_end` events report `isError: true`. The result is still returned to the model unchanged.
