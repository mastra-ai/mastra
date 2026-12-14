---
'@mastra/factory': patch
---

Fixed Factory MCP tool calls not seeing a client disconnect that happens before the response starts. The disconnect now aborts the tool call's abort signal, so tools that honor the signal stop early instead of running to completion. Tools that ignore the signal still finish.
