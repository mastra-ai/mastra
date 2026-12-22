---
'@mastra/core': patch
---

Fixed durable and evented agents calling a `defaultOptions` function with a request context that the agent's `requestContextSchema` refuses. `generate()` and `stream()` now check the request context first and throw `AGENT_REQUEST_CONTEXT_VALIDATION_FAILED`, as regular agents do. Before, a `defaultOptions` function that relied on the schema could fail with a `TypeError` instead.
