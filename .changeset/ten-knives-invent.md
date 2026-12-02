---
'@mastra/mcp': patch
---

Continued Memory-enabled agent conversations through generated `ask_<agent>` MCP tools: pass `threadId` and `resourceId` to keep memory across calls, and read the `threadId` the run used from the result. Fixes #29673.
