---
'@mastra/core': patch
---

Fixed durable agents ignoring MCP server instructions. Tools from an MCP server with `forwardInstructions: true` now add that server's guidance to the prompt on durable and evented agents, as they already did on regular agents.
