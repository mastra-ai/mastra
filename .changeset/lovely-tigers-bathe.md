---
'@mastra/factory': patch
---

Fixed Factory MCP tool calls continuing to run after the client disconnects before a response is sent. Disconnected callers now abort in-flight tool calls instead of letting them finish and commit side effects.
