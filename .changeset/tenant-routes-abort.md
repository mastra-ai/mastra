---
'@mastra/server': patch
---

Fixed the thread abort and thread subscribe routes for durable agents whose `memory` is a function. Both routes now pass the request context of the HTTP request to the agent, so they find a run that another server executes.
