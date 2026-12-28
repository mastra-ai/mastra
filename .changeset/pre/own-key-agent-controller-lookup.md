---
'@mastra/core': patch
---

Fixed AgentController lookups returning an inherited function for names like `toString`. `mastra.getAgentController()` and `getAgentControllerById()` now return `undefined` for keys that are not registered, so the HTTP routes respond with 404 instead of a 500 error.
