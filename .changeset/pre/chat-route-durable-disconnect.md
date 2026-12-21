---
'@mastra/ai-sdk': patch
---

Fixed `chatRoute()` aborting durable agent runs when the client disconnects. Without `resumable: true`, the route passed the HTTP request's abort signal to the agent, so closing the browser tab stopped a durable run that should have kept going. Durable agents now detach from the connection like they do on the built-in `/agents/:agentId/stream` route, and you can follow the run again with `observe()`. Non-durable agents still stop when the client disconnects.
